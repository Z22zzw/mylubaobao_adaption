import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';
import { EntryShell } from './entry-shell.tsx';
import './admin-login.css';

export function StudentEntry({ onBack }: { onBack: () => void }) {
  const [url, setUrl] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/student-entry', { signal: controller.signal, cache: 'no-store' })
      .then(async response => { if (!response.ok) throw new Error(); return response.json() as Promise<{ url: string | null }>; })
      .then(value => setUrl(value.url)).catch(() => { if (!controller.signal.aborted) setUrl(null); });
    return () => controller.abort();
  }, []);
  return (
    <EntryShell label="学生加入课堂">
      <div className="entry-view panel-form">
        <button type="button" className="admin-login-back" onClick={onBack}>返回身份选择</button>
        <h1>学生 · 加入课堂</h1>
        <p className="entry-sub">
          {url === undefined ? '正在查找课堂…' : url ? '从名单选择本人后进入课堂。' : '本场尚未开放，请使用老师提供的课堂链接。'}
        </p>
        {url === undefined ? (
          <div className="admin-login-loading" role="status">
            <span className="admin-login-skeleton" aria-hidden="true" />
            <span className="admin-login-skeleton short" aria-hidden="true" />
            <span className="sr-only">正在查找课堂…</span>
          </div>
        ) : (
          <div className="auth-actions">
            {url
              ? <Button variant="primary" onClick={() => { window.location.assign(url); }}>加入课堂</Button>
              : <Button onClick={() => { window.location.reload(); }}>重试</Button>}
          </div>
        )}
        <p className="auth-foot">课堂开放后此处显示「加入课堂」，从名单选择本人后进入手机参与页。</p>
      </div>
    </EntryShell>
  );
}
