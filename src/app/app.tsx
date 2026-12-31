import { lazy, Suspense, useEffect, useLayoutEffect } from 'react';
import { Sidebar } from '../components/layout/sidebar.tsx';
import { Button } from '../components/ui/controls.tsx';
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
 * 角色落地：管理员全站；教务组只进档案库（地址栏改别的也拉回 #/archive）；
 * 主讲人与讲台配对会话只渲染讲台、不显示侧栏（地址栏改别的也拉回 #/stage）。
 */
export function App({ role = 'admin', name }: { role?: AppRole; name?: string }) {
  const routePage = usePage();
  const stageOnly = role === 'speaker' || role === 'stage';
  const staffOnly = role === 'staff';
  const page = stageOnly ? 'stage' : staffOnly ? 'archive' : routePage;
  const meeting = useMeetingSession(role === 'admin');
  const meetingAudioBusy = useMeetingAudioBusy(role === 'admin' && page === 'archive');
  const { preferences, status, update, retry } = usePreferences();

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
  }, [preferences.theme]);

  useEffect(() => {
    if (!stageOnly) return;
    if (window.location.hash !== '#/stage') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search + '#/stage');
    }
  }, [stageOnly, routePage]);

  useEffect(() => {
    if (!staffOnly) return;
    if (window.location.hash !== '#/archive') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search + '#/archive');
    }
  }, [staffOnly, routePage]);

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      // 讲台退出登录同时清掉本机记住的设备令牌，下次进入需重新配对或登录账号。
      clearSavedStageToken();
      // 讲台地址只留给已授权会话：退出后回到普通登录页，避免停在配对码页。
      if (stageOnly) window.history.replaceState(null, '', window.location.pathname + window.location.search + '#/admin');
      window.location.reload();
    }
  }

  if (status === 'loading') return <p className="app-loading muted" role="status">正在读取界面设置…</p>;

  // 教务组只保留档案库入口，其余导航（讲台/控台）不渲染；常驻人员分类仅管理员可见。
  const links = staffOnly ? pageLinks.filter(link => link.id === 'archive') : pageLinks;

  return (
    <SessionIdentityContext.Provider value={{ role, name }}>
      <div className="app">
        {page !== 'stage' && (
          <Sidebar page={page} links={links} theme={preferences.theme} role={role} name={name}
            onNavigate={() => undefined}
            onToggleTheme={() => update({ theme: preferences.theme === 'light' ? 'dark' : 'light' })}
            onLogout={() => void logout()} />
        )}
        <main className="app-view" id="main-content">
          <Suspense fallback={<div className="app-loading" aria-busy="true" />}>
            {page === 'admin' && <AdminPage inspectorWidth={preferences.inspectorWidth} session={meeting}
              onInspectorWidthChange={(inspectorWidth) => update({ inspectorWidth })} />}
            {page === 'stage' && <StagePage
              onLogout={stageOnly ? () => void logout() : undefined}
              accountName={role === 'speaker' ? name : undefined} />}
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
