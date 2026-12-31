import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { latestStartIndex, planScreens, type StreamScreen } from './wall-stream.ts';

export interface WallStreamOptions {
  /** 内容签名：文本或条数变化时重规划并重新开始流式滚动。 */
  signature: string;
  /** 单条消息内正文元素的选择器（用于单条高于可视区时按整行分屏）。 */
  bodySelector: string;
  /** 关闭自动滚动（标准整卡紧凑模式）。 */
  enabled?: boolean;
  /** 循环播放（高频问题小区域）：到末尾后回到开头继续。 */
  loop?: boolean;
}

const SCROLL_MS = 460;
const PAUSE_MS = 6000;

/**
 * 互动墙流式自适应滚动：
 * - 把内容按整条消息切成屏，自动逐屏平移展示（无滚动条、不裁半行、不省略内容）；
 * - 初始与新消息到达时从「最新消息的第一屏」开始播到最新一屏后停住；
 * - 用户滚轮/触摸可临时接管，6 秒后自动恢复；
 * - reduced-motion 或未启用时静态显示最新一屏。
 */
export function useWallStream<T extends HTMLElement>({ signature, bodySelector, enabled = true, loop = false }: WallStreamOptions) {
  const viewRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<T | null>(null);
  const [view, setView] = useState<{ offset: number; animate: boolean }>({ offset: 0, animate: false });

  useEffect(() => {
    const viewEl = viewRef.current;
    const trackEl = trackRef.current;
    if (!enabled || !viewEl || !trackEl) return;
    let disposed = false;
    let screens: StreamScreen[] = [];
    let index = 0;
    let timer = 0;
    let pausedUntil = 0;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const auto = !reduced;

    const readItems = () => Array.from(trackEl.children).map(element => {
      const el = element as HTMLElement;
      const body = el.querySelector<HTMLElement>(bodySelector);
      const lineH = body ? parseFloat(getComputedStyle(body).lineHeight) : 0;
      return {
        top: el.offsetTop,
        height: el.offsetHeight,
        chars: (el.textContent ?? '').length,
        bodyTop: body ? body.offsetTop : el.offsetTop,
        lineH: Number.isFinite(lineH) ? lineH : 0,
      };
    });

    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(step, Math.max(60, Math.round(ms)));
    };

    const rebuild = () => {
      if (disposed) return;
      screens = planScreens(readItems(), viewEl.clientHeight);
      window.clearTimeout(timer);
      if (!screens.length) {
        setView(prev => (prev.offset === 0 && !prev.animate ? prev : { offset: 0, animate: false }));
        return;
      }
      index = loop ? 0 : latestStartIndex(screens);
      if (!auto) {
        setView({ offset: screens[screens.length - 1]!.offset, animate: false });
        return;
      }
      setView({ offset: screens[index]!.offset, animate: false });
      schedule(screens[index]!.dwell + SCROLL_MS);
    };

    const step = () => {
      if (disposed || !auto) return;
      if (pausedUntil > Date.now()) { schedule(pausedUntil - Date.now()); return; }
      if (index >= screens.length - 1) {
        if (loop && screens.length > 1) {
          index = 0;
          setView({ offset: screens[0]!.offset, animate: true });
          schedule(screens[0]!.dwell + SCROLL_MS + 900);
        }
        return;
      }
      index += 1;
      setView({ offset: screens[index]!.offset, animate: true });
      schedule(screens[index]!.dwell + SCROLL_MS);
    };

    const manual = (delta: number) => {
      pausedUntil = Date.now() + PAUSE_MS;
      window.clearTimeout(timer);
      const maxOffset = Math.max(0, trackEl.offsetHeight - viewEl.clientHeight);
      setView(prev => {
        const offset = Math.min(maxOffset, Math.max(0, prev.offset + delta));
        return offset === prev.offset && !prev.animate ? prev : { offset, animate: false };
      });
      if (auto) timer = window.setTimeout(rebuild, PAUSE_MS);
    };

    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < 1) return;
      event.preventDefault();
      manual(event.deltaY);
    };
    let touchY = 0;
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0; };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? touchY;
      const delta = touchY - y;
      if (Math.abs(delta) > 2) { event.preventDefault(); manual(delta); }
      touchY = y;
    };

    viewEl.addEventListener('wheel', onWheel, { passive: false });
    viewEl.addEventListener('touchstart', onTouchStart, { passive: true });
    viewEl.addEventListener('touchmove', onTouchMove, { passive: false });
    const observer = new ResizeObserver(() => rebuild());
    observer.observe(viewEl);
    observer.observe(trackEl);
    rebuild();

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      observer.disconnect();
      viewEl.removeEventListener('wheel', onWheel);
      viewEl.removeEventListener('touchstart', onTouchStart);
      viewEl.removeEventListener('touchmove', onTouchMove);
    };
  }, [signature, bodySelector, enabled, loop]);

  const style: CSSProperties = {
    transform: `translateY(-${view.offset}px)`,
    transition: view.animate ? undefined : 'none',
  };
  return { viewRef, trackRef, style };
}
