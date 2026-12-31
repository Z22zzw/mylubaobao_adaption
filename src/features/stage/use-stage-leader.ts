import { useEffect, useState } from 'react';

/**
 * 同一讲台端多标签页选主：同一浏览器共享 localStorage 身份（ownerId），
 * 只允许一个标签实际采音；其余标签只读提示，不弹抢麦弹窗。
 * 2 秒心跳、6 秒过期、pagehide 释放；主标签关闭或刷新后其它标签数秒内自动接任。
 */
const leaderKey = 'mylubaobao.stage.capture-leader';
const tabId = crypto.randomUUID();

type Lock = { id?: unknown; at?: unknown };

function readLock(): Lock | null {
  try {
    const raw = window.localStorage.getItem(leaderKey);
    return raw ? JSON.parse(raw) as Lock : null;
  } catch { return null; }
}

export function useStageLeader(): boolean {
  const [leader, setLeader] = useState(false);
  useEffect(() => {
    let released = false;
    const claim = () => {
      try {
        const now = Date.now();
        const current = readLock();
        const stale = !current || typeof current.at !== 'number' || now - current.at > 6_000;
        if (current?.id === tabId || stale) {
          window.localStorage.setItem(leaderKey, JSON.stringify({ id: tabId, at: now }));
          setLeader(true);
          return;
        }
        setLeader(false);
      } catch {
        // 存储不可用（隐私模式）：无法跨标签协调，按单窗口放行。
        setLeader(true);
      }
    };
    const release = () => {
      if (released) return;
      released = true;
      try {
        if (readLock()?.id === tabId) window.localStorage.removeItem(leaderKey);
      } catch { /* 存储不可用忽略 */ }
    };
    claim();
    const timer = window.setInterval(claim, 2_000);
    window.addEventListener('pagehide', release);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', release);
      release();
    };
  }, []);
  return leader;
}
