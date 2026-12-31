import { useEffect, useState } from 'react';

/**
 * 秒级时钟：只在显示的秒数变化时更新状态（最多 1 次/秒），
 * 避免 200ms 轮询让控台/讲台整页连同画布、课件条每秒重算 5 次。
 * signature 变化（倒计时起止、重置、相位切换）时立即对齐当前时间。
 */
export function useSecondClock(active: boolean, signature: string) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
  }, [signature]);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(current => {
        const next = Date.now();
        return Math.floor(next / 1000) === Math.floor(current / 1000) ? current : next;
      });
    }, 200);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}
