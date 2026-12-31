import type { AppPreferences } from '../../contracts/settings.ts';
import { Icon } from '../ui/icon.tsx';
import type { IconName } from '../ui/icon.tsx';
import { IdentityMenu } from './identity-menu.tsx';

type Props = {
  page: string;
  links: readonly { id: string; label: string; icon: IconName; href: string }[];
  theme: AppPreferences['theme'];
  role: 'admin' | 'staff' | 'speaker' | 'stage';
  name?: string;
  width: number;
  compact: boolean;
  onNavigate: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
};

// 统一壳左栏：宽度由外层拖拽决定，收窄到最小只剩图标（文字隐藏，保留 title / aria-label）。
// 底部顺序固定：主题切换（纯图标）→ 常驻身份入口（最底）。
export function Sidebar({ page, links, theme, role, name, width, compact, onNavigate, onToggleTheme, onLogout }: Props) {
  const themeLabel = theme === 'light' ? '切换到黑夜模式' : '切换到白天模式';

  return (
    <aside className="sidebar" data-compact={compact || undefined} style={{ width: width + 'px' }}>
      <div className="brand">
        <div className="brand-mark"><Icon name="spark" /></div>
        <span className="brand-copy"><b>课堂现场</b><span>mylubaobao</span></span>
      </div>
      <nav className="primary-nav" aria-label="主导航">
        {links.map((link) => (
          <a className="nav-link" href={link.href} key={link.id} title={link.label}
            aria-label={link.label} aria-current={page === link.id ? 'page' : undefined}
            onClick={event => {
              if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) onNavigate();
            }}>
            <Icon name={link.icon} />
            <span className="nav-label">{link.label}</span>
          </a>
        ))}
      </nav>
      <div className="rail-foot">
        <button className="nav-link theme-toggle" type="button" onClick={onToggleTheme}
          title={themeLabel} aria-label={themeLabel}>
          <Icon name={theme === 'light' ? 'moon' : 'sun'} />
        </button>
        <IdentityMenu role={role} name={name} onLogout={onLogout} />
      </div>
    </aside>
  );
}
