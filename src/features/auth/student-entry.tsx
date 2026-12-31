import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';

export function StudentEntry({ onBack }: { onBack: () => void }) {
  const [url, setUrl] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/student-entry', { signal: controller.signal, cache: 'no-store' })
      .then(async response => { if (!response.ok) throw new Error(); return response.json() as Promise<{ url: string | null }>; })
      .then(value => setUrl(value.url)).catch(() => { if (!controller.signal.aborted) setUrl(null); });
    return () => controller.abort();
  }, []);
  return <main className="admin-login"><section className="admin-login-card">
    <button type="button" className="admin-login-back" onClick={onBack}>返回身份选择</button>
    <div className="admin-login-mark"><Icon name="user" /></div>
    <div className="admin-login-title"><h1>学生 · 加入课堂</h1></div>
    {url === undefined ? (
      <div className="admin-login-loading" role="status">
        <span className="admin-login-skeleton" aria-hidden="true" />
        <span className="admin-login-skeleton short" aria-hidden="true" />
        <span className="sr-only">正在查找课堂…</span>
      </div>
    ) : (
      <>
        <p className="muted">{url ? '从名单选择本人后进入课堂。' : '本场尚未开放，请使用老师提供的课堂链接。'}</p>
        {url
          ? <Button variant="primary" onClick={() => { window.location.assign(url); }}>加入课堂</Button>
          : <Button onClick={() => { window.location.reload(); }}>重试</Button>}
      </>
    )}
  </section></main>;
}
