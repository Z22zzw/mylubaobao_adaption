import { useEffect, useState, type FormEvent } from 'react';
import { Button, Field, Segmented } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import {
  staffAccountErrorText, staffAccountsApi, staffRoleLabels, type StaffAccount, type StaffRole,
} from './staff-accounts-api.ts';
import './staff-page.css';

const roleOptions: readonly { value: StaffRole; label: string }[] = [
  { value: 'staff', label: '教务组' },
  { value: 'speaker', label: '主讲人' },
];

const roleScopeHint: Record<StaffRole, string> = {
  staff: '登录后进入档案库：学生档案可管理，学习生、课堂作业、课堂记录可查阅导出。',
  speaker: '登录后直接进入讲台展示画面，只能放映与本机采音、字幕。',
};

/** 档案库「常驻人员」：常驻的教务组与主讲人账号，停用或改密后立即踢出已登录设备。 */
export function StaffAccountsSettings() {
  const [accounts, setAccounts] = useState<StaffAccount[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [pendingId, setPendingId] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<StaffRole>('staff');
  const [password, setPassword] = useState('');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  const [resetTarget, setResetTarget] = useState<StaffAccount | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [resetError, setResetError] = useState('');
  const [resetting, setResetting] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<StaffAccount | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoadError('');
    void staffAccountsApi.list().then(list => {
      if (alive) setAccounts(list);
    }, (error: unknown) => {
      if (alive) setLoadError(staffAccountErrorText(error, '无法读取人员账号，请重试。'));
    });
    return () => { alive = false; };
  }, [reload]);

  function openCreate() {
    setName('');
    setUsername('');
    setRole('staff');
    setPassword('');
    setCreateError('');
    setCreateOpen(true);
  }

  function closeCreate() {
    if (!creating) setCreateOpen(false);
  }

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    setCreateError('');
    setCreating(true);
    try {
      const created = await staffAccountsApi.create({ name: name.trim(), username: username.trim(), password, role });
      setAccounts(list => [...(list ?? []), created]);
      setCreateOpen(false);
      setActionError('');
      setNotice(`已创建「${created.name}」的${staffRoleLabels[created.role]}账号。`);
    } catch (error) {
      setCreateError(staffAccountErrorText(error, '创建账号失败，请重试。'));
    } finally {
      setCreating(false);
    }
  }

  async function toggleEnabled(account: StaffAccount) {
    if (pendingId) return;
    setPendingId(account.id);
    setActionError('');
    setNotice('');
    try {
      const updated = await staffAccountsApi.update(account.id, { enabled: !account.enabled });
      setAccounts(list => list?.map(item => item.id === updated.id ? updated : item) ?? null);
      setNotice(updated.enabled ? `已启用「${updated.name}」。` : `已停用「${updated.name}」，已登录的设备会立即退出。`);
    } catch (error) {
      setActionError(staffAccountErrorText(error, '保存启用状态失败，请重试。'));
    } finally {
      setPendingId('');
    }
  }

  function closeReset() {
    if (!resetting) { setResetTarget(null); setResetError(''); }
  }

  async function resetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resetTarget || resetting) return;
    setResetError('');
    setResetting(true);
    try {
      const updated = await staffAccountsApi.update(resetTarget.id, { password: newPassword });
      setAccounts(list => list?.map(item => item.id === updated.id ? updated : item) ?? null);
      setResetTarget(null);
      setNewPassword('');
      setActionError('');
      setNotice(`已重置「${updated.name}」的密码，旧登录已失效。`);
    } catch (error) {
      setResetError(staffAccountErrorText(error, '重置密码失败，请重试。'));
    } finally {
      setResetting(false);
    }
  }

  function closeDelete() {
    if (!deleting) { setDeleteTarget(null); setDeleteError(''); }
  }

  async function removeAccount() {
    if (!deleteTarget || deleting) return;
    setDeleteError('');
    setDeleting(true);
    try {
      await staffAccountsApi.remove(deleteTarget.id);
      const removed = deleteTarget;
      setAccounts(list => list?.filter(item => item.id !== removed.id) ?? null);
      setDeleteTarget(null);
      setActionError('');
      setNotice(`已删除「${removed.name}」的账号。`);
    } catch (error) {
      setDeleteError(staffAccountErrorText(error, '删除账号失败，请重试。'));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="page-head archive-heading">
        <h1>常驻人员</h1>
        <Button icon="plus" onClick={openCreate}>新增人员</Button>
      </div>
      <div className="staff-accounts">
        {notice && <p className="small muted" role="status">{notice}</p>}
      {actionError && <p className="staff-accounts-error" role="alert">{actionError}</p>}
      {loadError ? (
        <div className="staff-accounts-state">
          <p role="alert">{loadError}</p>
          <Button onClick={() => setReload(value => value + 1)}>重试</Button>
        </div>
      ) : accounts === null ? (
        <p className="small muted" role="status">正在读取人员账号…</p>
      ) : accounts.length === 0 ? (
        <p className="small muted staff-accounts-state">还没有常驻人员账号。</p>
      ) : (
        <ul className="staff-account-list" aria-label="常驻人员账号">
          {accounts.map(account => (
            <li key={account.id} className="staff-account-row" data-disabled={!account.enabled}>
              <div className="staff-account-who">
                <span className="staff-account-name">{account.name}</span>
                <span className="small muted">
                  {account.username} · {staffRoleLabels[account.role]}{account.enabled ? '' : ' · 已停用'}
                </span>
              </div>
              <div className="staff-account-actions">
                <Button disabled={pendingId === account.id} aria-label={`重置${account.name}的密码`}
                  onClick={() => { setNewPassword(''); setResetError(''); setResetTarget(account); }}>重置密码</Button>
                <Button disabled={pendingId === account.id} aria-label={`${account.enabled ? '停用' : '启用'}${account.name}`}
                  onClick={() => void toggleEnabled(account)}>{account.enabled ? '停用' : '启用'}</Button>
                <Button disabled={pendingId === account.id} aria-label={`删除${account.name}`}
                  onClick={() => { setDeleteError(''); setDeleteTarget(account); }}>删除</Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog label="新增人员" open={createOpen} onDismiss={closeCreate} busy={creating}>
        <form className="staff-account-form" onSubmit={e => void createAccount(e)}>
          <label className="staff-account-field" htmlFor="staff-account-name">
            <span>姓名</span>
            <Field id="staff-account-name" data-dialog-initial-focus value={name} maxLength={24} required
              placeholder="例如 王老师" autoComplete="off" disabled={creating}
              onChange={e => setName(e.target.value)} />
          </label>
          <label className="staff-account-field" htmlFor="staff-account-username">
            <span>登录名</span>
            <Field id="staff-account-username" value={username} maxLength={24} required
              placeholder="3–24 位字母、数字或 . _ -" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
              disabled={creating} onChange={e => setUsername(e.target.value)} />
          </label>
          <div className="staff-account-field">
            <span id="staff-account-role-label">角色</span>
            <Segmented label="角色" value={role} options={roleOptions} onChange={setRole} disabled={creating} />
            <p className="small muted">{roleScopeHint[role]}</p>
          </div>
          <label className="staff-account-field" htmlFor="staff-account-password">
            <span>初始密码<em>至少 8 位</em></span>
            <Field id="staff-account-password" type="password" value={password} minLength={8} maxLength={128} required
              placeholder="至少 8 位" autoComplete="new-password" disabled={creating}
              onChange={e => setPassword(e.target.value)} />
          </label>
          {createError && <p className="staff-account-error" role="alert">{createError}</p>}
          <div className="staff-account-form-actions">
            <Button onClick={closeCreate} disabled={creating}>取消</Button>
            <Button type="submit" variant="primary" disabled={creating}>{creating ? '正在创建…' : '创建账号'}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog label="重置密码" open={!!resetTarget} onDismiss={closeReset} busy={resetting}>
        <form className="staff-account-form" onSubmit={e => void resetPassword(e)}>
          <p className="small muted">
            {resetTarget ? `为「${resetTarget.name}」（${resetTarget.username}）设置新密码。保存后该账号已登录的设备需要重新登录。` : ''}
          </p>
          <label className="staff-account-field" htmlFor="staff-account-new-password">
            <span>新密码<em>至少 8 位</em></span>
            <Field id="staff-account-new-password" data-dialog-initial-focus type="password" value={newPassword}
              minLength={8} maxLength={128} required placeholder="至少 8 位" autoComplete="new-password" disabled={resetting}
              onChange={e => setNewPassword(e.target.value)} />
          </label>
          {resetError && <p className="staff-account-error" role="alert">{resetError}</p>}
          <div className="staff-account-form-actions">
            <Button onClick={closeReset} disabled={resetting}>取消</Button>
            <Button type="submit" variant="primary" disabled={resetting}>{resetting ? '正在保存…' : '保存新密码'}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog label="删除人员账号" open={!!deleteTarget} onDismiss={closeDelete} busy={deleting}>
        <div className="staff-account-form">
          <p>{deleteTarget ? `删除「${deleteTarget.name}」（${deleteTarget.username}）的账号？删除后无法再登录，已登录的设备会立即退出。` : ''}</p>
          {deleteError && <p className="staff-account-error" role="alert">{deleteError}</p>}
          <div className="staff-account-form-actions">
            <Button data-dialog-initial-focus onClick={closeDelete} disabled={deleting}>取消</Button>
            <Button variant="primary" onClick={() => void removeAccount()} disabled={deleting}>
              {deleting ? '正在删除…' : '确认删除'}
            </Button>
          </div>
        </div>
      </Dialog>
      </div>
    </>
  );
}
