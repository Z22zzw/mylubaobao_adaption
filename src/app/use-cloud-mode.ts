import { useEffect, useState } from 'react';

type SessionState = { authenticated: boolean; cloudMode?: boolean };

let cachedCloudMode: boolean | undefined;

/** 云端模式只在首次挂载时读取一次会话状态，供各页面隐藏本机专属能力。 */
export function useCloudMode() {
  const [cloudMode, setCloudMode] = useState(cachedCloudMode ?? false);

  useEffect(() => {
    if (cachedCloudMode !== undefined) return;
    const controller = new AbortController();
    fetch('/api/auth/session', { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<SessionState> : null)
      .then(state => {
        cachedCloudMode = !!state?.cloudMode;
        setCloudMode(cachedCloudMode);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  return cloudMode;
}
