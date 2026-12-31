import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import type { AvatarAsset } from '../../contracts/avatars.ts';
import { EntryShell } from './entry-shell.tsx';
import { consumeSwitch } from './switch-notice.ts';
import './admin-login.css';

export type EntryIdentity = 'staff' | 'speaker' | 'student';

// 身份胶囊头像直接复用项目现有头像系统（src/contracts/avatars.ts 的 student-1..8 资源，不另裁图）。
const options: Array<{
  id: EntryIdentity; title: string; sub: string; avatar: AvatarAsset;
}> = [
  { id: 'staff', title: '管理人员', sub: '管理员 · 教务人员', avatar: 'student-5' },
  { id: 'speaker', title: '主讲人', sub: '配对码进入讲台', avatar: 'student-7' },
  { id: 'student', title: '学生', sub: '看课件 · 互动 · 交作业', avatar: 'student-3' },
];

/**
 * 未登录首屏：全铺淡蓝画布，左鲁宝宝、右三枚身份胶囊。
 * 胶囊悬停 / 聚焦时整枚胶囊变色，头像圆底不变；键盘 ↑↓ 在胶囊间移动、Enter 进入。
 * restoreFocus 由父级在上次选择后传回，返回时自动聚焦并高亮原胶囊；切换身份后经 sessionStorage 恢复上次高亮与提示。
 */
export function IdentityEntry({ notice, restoreFocus, onSelect }: {
  notice?: string; restoreFocus?: EntryIdentity | null; onSelect: (id: EntryIdentity) => void;
}) {
  const [restored, setRestored] = useState<EntryIdentity | null>(null);
  const [switchNotice, setSwitchNotice] = useState('');
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (restoreFocus) {
      const index = options.findIndex(option => option.id === restoreFocus);
      const button = index >= 0 ? buttons.current[index] : null;
      if (button) button.focus({ preventScroll: true });
      setRestored(restoreFocus);
      const timer = window.setTimeout(() => setRestored(null), 1600);
      return () => window.clearTimeout(timer);
    }
    const saved = consumeSwitch();
    if (saved.identity && options.some(option => option.id === saved.identity)) {
      setRestored(saved.identity);
      setSwitchNotice(saved.notice);
    }
  }, [restoreFocus]);

  const moveFocus = (from: number, step: number) => {
    const next = (from + step + options.length) % options.length;
    buttons.current[next]?.focus();
  };

  const shownNotice = switchNotice || notice;

  return (
    <EntryShell label="选择进入身份">
      <div className="entry-view">
        <h1>选择身份进入</h1>
        <p className="entry-lead">用哪个身份上课，就从这里进。进入后可在账号菜单切换身份。</p>
        {shownNotice && (
          <p className="entry-notice" role="status">
            <Icon name="info" /><span>{shownNotice}</span>
          </p>
        )}
        <div className="pills" role="group" aria-label="进入身份">
          {options.map((option, index) => {
            const isRestored = restored === option.id;
            return (
              <button
                key={option.id}
                ref={el => { buttons.current[index] = el; }}
                type="button"
                className={`pill${isRestored ? ' is-restored' : ''}`}
                title={option.sub}
                onKeyDown={event => {
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    moveFocus(index, event.key === 'ArrowDown' ? 1 : -1);
                  } else if (event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    buttons.current[event.key === 'Home' ? 0 : options.length - 1]?.focus();
                  }
                }}
                onClick={() => {
                  setRestored(null);
                  setSwitchNotice('');
                  onSelect(option.id);
                }}
              >
                <span className="pill-avatar" aria-hidden="true">
                  <SpeakerAvatar asset={option.avatar} />
                </span>
                <span className="pill-copy">
                  <b>{option.title}</b>
                  <span>{option.sub}</span>
                </span>
                {isRestored && <span className="pill-flag">上次登录</span>}
                <span className="pill-go" aria-hidden="true"><Icon name="chevron" /></span>
              </button>
            );
          })}
        </div>
      </div>
    </EntryShell>
  );
}

/** 读取会话期间的入口骨架：与首屏同构（同一画布与同一只鲁宝宝），避免加载完成后布局跳动。 */
export function EntryLoading() {
  return (
    <EntryShell label="正在读取登录状态">
      <div className="entry-view" aria-busy="true">
        <span className="entry-shell-title-skeleton" aria-hidden="true" />
        <div className="pills" aria-hidden="true">
          {options.map(option => (
            <span key={option.id} className="pill-skeleton" />
          ))}
        </div>
        <span className="sr-only" role="status">正在读取登录状态…</span>
      </div>
    </EntryShell>
  );
}
