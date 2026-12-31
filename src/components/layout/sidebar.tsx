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
  onNavigate: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
};

// 固定 72px 图标栏：图标在上、名称在下；不拖宽、不折叠。
// 底部顺序固定：主题切换 → 常驻身份入口（最底）。
export function Sidebar({ page, links, theme, role, name, onNavigate, onToggleTheme, onLogout }: Props) {
  const themeLabel = theme === 'light' ? '切换到黑夜模式' : '切换到白天模式';

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark"><Icon name="spark" /></div>
      </div>
      <nav className="primary-nav" aria-label="主导航">
        {links.map((link) => (
          <a className="nav-link" href={link.href} key={link.id} title={link.label}
            aria-label={link.label} aria-current={page === link.id ? 'page' : undefined}
            onClick={event => {
              if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) onNavigate();
            }}>
            <Icon name={link.icon} />
            <span>{link.label}</span>
          </a>
        ))}
      </nav>
      <button className="nav-link theme-toggle" type="button" onClick={onToggleTheme}
        title={themeLabel} aria-label={themeLabel}>
        <Icon name={theme === 'light' ? 'moon' : 'sun'} />
      </button>
      <IdentityMenu role={role} name={name} onLogout={onLogout} />
    </aside>
  );
}
