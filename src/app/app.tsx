import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Sidebar } from '../components/layout/sidebar.tsx';
import { ResizablePane } from '../components/layout/resizable-pane.tsx';
import { Button } from '../components/ui/controls.tsx';
import { paneWidths } from '../contracts/settings.ts';
import { useMeetingAudioBusy } from '../features/meeting/use-meeting-audio-busy.ts';
import { useMeetingSession } from '../features/meeting/use-meeting-session.ts';
import { SessionIdentityContext, type AppRole } from '../features/auth/session-role.ts';
import { clearSavedStageToken } from '../features/auth/stage-pairing.tsx';
import { pageLinks, usePage } from './router.ts';
import { usePreferences } from './use-preferences.ts';

// 首屏只保留骨架；控台、讲台、档案库按需拉取。
const AdminPage = lazy(() => import('../features/admin/admin-page.tsx'));
const StagePage = lazy(() => import('../features/stage/stage-page.tsx'));
const ArchivePage = lazy(() => import('../features/archive/archive-page.tsx'));

/**
 * 角色落地：管理员全站（不含讲台：讲台仅限配对码进入）；教务组只进档案库
 * （地址栏改别的也拉回 #/archive）；讲台配对会话只渲染讲台、不显示侧栏
 * （地址栏改别的也拉回 #/stage）。
 */
export function App({ role = 'admin', name }: { role?: AppRole; name?: string }) {
  const routePage = usePage();
  const stageOnly = role === 'stage';
  const staffOnly = role === 'staff';
  // 管理员地址栏输入 #/stage 不进入讲台，一律落回控台。
  const page = stageOnly ? 'stage' : staffOnly ? 'archive' : routePage === 'stage' ? 'admin' : routePage;
  const meeting = useMeetingSession(role === 'admin');
  const meetingAudioBusy = useMeetingAudioBusy(role === 'admin' && page === 'archive');
  const { preferences, status, update, retry } = usePreferences();
  const [resizingSidebar, setResizingSidebar] = useState<number | null>(null);
  const sidebar = paneWidths.sidebar;
  const sidebarCollapsed = preferences.sidebarCollapsed;
  const sidebarPreferred = Math.min(sidebar.max, Math.max(sidebar.min, preferences.sidebarWidth));
  // 拖拽中始终按实时宽度渲染：收纳态（72px 图标栏）也能直接向右拖出展开，不被 collapsed 锁死。
  const sidebarWidth = resizingSidebar !== null
    ? Math.min(sidebar.max, Math.max(sidebar.min, resizingSidebar))
    : sidebarCollapsed ? sidebar.collapsed : sidebarPreferred;
  const sidebarCompact = sidebarWidth <= sidebar.min + 24;

  function toggleSidebar() {
    update({ sidebarCollapsed: !sidebarCollapsed });
  }

  function resizeSidebarEnd(next: number) {
    setResizingSidebar(null);
    if (next <= sidebar.min + 24) {
      // 拖到最小即收纳成图标栏，保留上次展开宽度以便双击恢复。
      if (!sidebarCollapsed) update({ sidebarCollapsed: true });
      return;
    }
    const rounded = Math.round(next);
    if (rounded === sidebarPreferred && !sidebarCollapsed) return;
    update({ sidebarCollapsed: false, sidebarWidth: rounded });
  }

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
  }, [preferences.theme]);

  useEffect(() => {
    if (!stageOnly) return;
    if (window.location.hash !== '#/stage') {
      // 保留历史 state：返回身份选择依赖入口在历史记录上打的标记，不能在这里清掉。
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + '#/stage');
    }
  }, [stageOnly, routePage]);

  useEffect(() => {
    if (!staffOnly) return;
    if (window.location.hash !== '#/archive') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + '#/archive');
    }
  }, [staffOnly, routePage]);

  useEffect(() => {
    if (stageOnly) return;
    // 讲台仅限配对码进入：管理员（及教务组）地址栏输入 #/stage 时改回控台/档案库地址。
    if (window.location.hash === '#/stage') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + (staffOnly ? '#/archive' : '#/admin'));
    }
  }, [stageOnly, staffOnly, routePage]);

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      // 讲台退出登录同时清掉本机记住的设备令牌，下次进入需重新配对或登录账号。
      clearSavedStageToken();
      // 退出后回到身份选择页：清掉路由 hash 与历史 state（标记），下次进入重新压栈，避免讲台地址残留导致落错页。
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      window.location.reload();
    }
  }

  if (status === 'loading') return <p className="app-loading muted" role="status">正在读取界面设置…</p>;

  // 教务组只保留档案库入口；管理员不含「讲台」（讲台仅限配对码进入）。
  const links = pageLinks.filter(link => (staffOnly ? link.id === 'archive' : link.id !== 'stage'));

  return (
    <SessionIdentityContext.Provider value={{ role, name }}>
      <div className={page === 'stage' ? 'app app--stage' : 'app'}
        style={page === 'stage' ? undefined : { '--sidebar-width': sidebarWidth + 'px' } as CSSProperties}>
        {page !== 'stage' && (
          <>
            <Sidebar page={page} links={links} theme={preferences.theme} role={role} name={name}
              width={sidebarWidth} compact={sidebarCompact}
              onNavigate={() => undefined}
              onToggleTheme={() => update({ theme: preferences.theme === 'light' ? 'dark' : 'light' })}
              onLogout={() => void logout()} />
            <ResizablePane className="sidebar-divider" label="调整左栏宽度" direction="right"
              min={sidebar.min}
              max={sidebar.max}
              value={sidebarWidth}
              onResize={(next) => setResizingSidebar(next)}
              onResizeCancel={() => setResizingSidebar(null)}
              onResizeEnd={resizeSidebarEnd}
              onToggle={toggleSidebar} />
          </>
        )}
        <main className={page === "admin" ? "app-view app-view--console" : "app-view"} id="main-content">
          <Suspense fallback={<div className="app-loading" aria-busy="true" />}>
            {page === 'admin' && <AdminPage inspectorWidth={preferences.inspectorWidth}
              onInspectorWidthChange={(inspectorWidth) => update({ inspectorWidth })}
              session={meeting} />}
            {page === 'stage' && <StagePage
              onLogout={stageOnly ? () => void logout() : undefined} />}
            {page === 'archive' && <ArchivePage meetingAudioBusy={meetingAudioBusy} />}
          </Suspense>
        </main>
        {status === 'saving' && <p className="preference-progress small muted" role="status">正在保存界面设置…</p>}
        {(status === 'load-error' || status === 'save-error') && (
          <div className="preference-error" role="status">
            <span>{status === 'load-error' ? '暂时无法读取界面设置。' : '界面设置未保存，当前调整仍在。'}</span>
            <Button onClick={retry}>重试</Button>
          </div>
        )}
      </div>
    </SessionIdentityContext.Provider>
  );
}
