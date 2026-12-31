import { useState } from 'react';
import { Button } from '../ui/controls.tsx';
import { Dialog } from '../ui/dialog.tsx';
import { SpeakerAvatar } from '../ui/speaker-avatar.tsx';
import type { AvatarAsset } from '../../contracts/avatars.ts';
import { ChangePasswordDialog } from './change-password-dialog.tsx';
import { rememberSwitch } from '../../features/auth/switch-notice.ts';
import './identity-menu.css';

type IdentityRole = 'admin' | 'staff' | 'speaker' | 'stage';

const roleLabels: Record<IdentityRole, string> = {
  admin: '管理员', staff: '教务组', speaker: '主讲人', stage: '讲台',
};

// 与登录首屏身份胶囊同一套头像：管理人员 student-5、主讲人 student-7。
const roleAvatars: Record<IdentityRole, AvatarAsset> = {
  admin: 'student-5', staff: 'student-5', speaker: 'student-7', stage: 'student-7',
};

/**
 * 侧栏最底部的常驻身份入口：头像 + 角色简称，点击弹出账号菜单。
 * 管理员可在此修改密码、切换身份或退出登录；教务组只有身份、切换身份与退出。
 */
export function IdentityMenu({ role, name, onLogout }: { role: IdentityRole; name?: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const isAdmin = role === 'admin';
  const roleLabel = roleLabels[role];
  const displayName = isAdmin ? 'admin' : name?.trim() || roleLabel;
  const avatar = roleAvatars[role];

  // 「切换身份」先记下上次身份与提示，退出回首页后高亮对应胶囊并展示提示；「退出登录」不记。
  const switchIdentity = () => {
    const identity = role === 'admin' || role === 'staff' ? 'staff' : 'speaker';
    rememberSwitch(identity, `已退出${roleLabel}身份，可选择其他身份登录。`);
    onLogout();
  };

  return (
    <>
      <button type="button" className="nav-link identity-entry" aria-haspopup="dialog" aria-expanded={open}
        aria-label={`账号菜单：${displayName}（${roleLabel}）`} title={`${displayName} · ${roleLabel}`}
        onClick={() => setOpen(true)}>
        <span className="identity-avatar"><SpeakerAvatar asset={avatar} /></span>
        <span className="identity-copy"><b>{displayName}</b><span>{roleLabel}</span></span>
      </button>
      <Dialog label="账号" open={open} onDismiss={() => setOpen(false)}>
        <div className="identity-menu">
          <div className="identity-who">
            <span className="identity-avatar identity-avatar--lg"><SpeakerAvatar asset={avatar} /></span>
            <span className="identity-who-text">
              <strong>{displayName}</strong>
              <span className="small muted">{roleLabel}</span>
            </span>
          </div>
          <div className="identity-menu-actions">
            {isAdmin && (
              <Button data-dialog-initial-focus onClick={() => { setOpen(false); setPasswordOpen(true); }}>修改密码</Button>
            )}
            <Button onClick={() => { setOpen(false); switchIdentity(); }}>切换身份</Button>
            <Button onClick={() => { setOpen(false); onLogout(); }}>退出登录</Button>
          </div>
          <p className="identity-menu-hint">切换身份会退出当前登录并回到身份选择页，重新选择其他身份登录。</p>
        </div>
      </Dialog>
      {isAdmin && <ChangePasswordDialog open={passwordOpen} onDismiss={() => setPasswordOpen(false)} />}
    </>
  );
}
