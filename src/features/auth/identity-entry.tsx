import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import './admin-login.css';

export type EntryIdentity = 'staff' | 'speaker' | 'student';

// 鲁宝宝专属形象（src/contracts/avatars.ts 的 bot 资源，讲台 / 控台 / 手机端共用同一套）。
const mascotSrcSet = '/avatars/bot-128.webp 1x, /avatars/bot-256.webp 2x';

// title/sub 文案供既有无障碍与单测约束使用；可见文字只有 title，sub 作为 title 提示与读屏补充。
const options: Array<{
  id: EntryIdentity; icon: 'settings' | 'screen' | 'user'; title: string; sub: string; gaze: { x: number; y: number };
}> = [
  { id: 'staff', icon: 'settings', title: '管理人员', sub: '管理员 · 教务人员', gaze: { x: 0.55, y: -0.8 } },
  { id: 'speaker', icon: 'screen', title: '主讲人', sub: '配对码进入讲台', gaze: { x: 0.8, y: 0 } },
  { id: 'student', icon: 'user', title: '学生', sub: '看课件 · 互动 · 交作业', gaze: { x: 0.55, y: 0.8 } },
];

function Brand() {
  return (
    <div className="entry-brand">
      <span className="entry-brand-mark"><Icon name="spark" /></span>
      <span>mylubaobao</span>
    </div>
  );
}

/**
 * 未登录首屏：居中一列，上方是项目自有鲁宝宝形象，下方单卡三行身份。
 * 悬停 / 聚焦某行时头像朝该行方向轻移；键盘 ↑↓ 在行间移动、Enter 进入。
 * restoreFocus 由父级在上次选择后传回，返回时自动聚焦并短暂高亮原行。
 */
export function IdentityEntry({ notice, restoreFocus, onSelect }: {
  notice?: string; restoreFocus?: EntryIdentity | null; onSelect: (id: EntryIdentity) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [restored, setRestored] = useState<EntryIdentity | null>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);

  const active = hovered ?? focused ?? -1;
  const gaze = active >= 0 ? options[active].gaze : { x: 0, y: 0 };

  useEffect(() => {
    if (!restoreFocus) return;
    const index = options.findIndex(option => option.id === restoreFocus);
    const button = index >= 0 ? buttons.current[index] : null;
    if (!button) return;
    button.focus({ preventScroll: true });
    setFocused(index);
    setRestored(restoreFocus);
    const timer = window.setTimeout(() => setRestored(null), 1600);
    return () => window.clearTimeout(timer);
  }, [restoreFocus]);

  const moveFocus = (from: number, step: number) => {
    const next = (from + step + options.length) % options.length;
    buttons.current[next]?.focus();
  };

  return (
    <main className="entry" aria-label="选择进入身份">
      <Brand />
      {notice && <p className="entry-notice" role="status">{notice}</p>}
      <div className="entry-stage">
        <div className="entry-hero">
          <span className="entry-halo" aria-hidden="true" />
          <img
            className="entry-mascot"
            src="/avatars/bot-128.webp"
            srcSet={mascotSrcSet}
            alt=""
            width={256}
            height={256}
            draggable={false}
            style={{ '--gx': gaze.x, '--gy': gaze.y } as CSSProperties}
          />
        </div>
        <div className="entry-card" role="group" aria-label="进入身份">
          {options.map((option, index) => (
            <button
              key={option.id}
              ref={el => { buttons.current[index] = el; }}
              type="button"
              className={`entry-option${restored === option.id ? ' is-restored' : ''}`}
              title={option.sub}
              style={{ '--i': index } as CSSProperties}
              onPointerEnter={() => setHovered(index)}
              onPointerLeave={() => setHovered(null)}
              onFocus={() => setFocused(index)}
              onBlur={() => setFocused(null)}
              onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  moveFocus(index, event.key === 'ArrowDown' ? 1 : -1);
                } else if (event.key === 'Home' || event.key === 'End') {
                  event.preventDefault();
                  buttons.current[event.key === 'Home' ? 0 : options.length - 1]?.focus();
                }
              }}
              onClick={() => { setHovered(null); setFocused(null); onSelect(option.id); }}
            >
              <span className="entry-option-icon"><Icon name={option.icon} /></span>
              <span className="entry-option-label">{option.title}</span>
              <span className="entry-option-go" aria-hidden="true"><Icon name="chevron" /></span>
            </button>
          ))}
        </div>
      </div>
    </main>
  );
}

/** 读取会话期间的入口骨架：与首屏同构，避免加载完成后布局跳动。 */
export function EntryLoading() {
  return (
    <main className="entry entry--loading" aria-busy="true" aria-label="正在读取登录状态">
      <Brand />
      <div className="entry-stage" aria-hidden="true">
        <div className="entry-hero"><span className="entry-mascot-placeholder" /></div>
        <div className="entry-card">
          {options.map((option, index) => (
            <span key={option.id} className="entry-option-skeleton" style={{ '--i': index } as CSSProperties} />
          ))}
        </div>
      </div>
      <span className="sr-only" role="status">正在读取登录状态…</span>
    </main>
  );
}
