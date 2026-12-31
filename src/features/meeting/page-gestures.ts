import { useCallback, useEffect, useRef, type CSSProperties, type MouseEvent, type PointerEvent } from 'react';

export type PageTurn = 'previous' | 'next';

/** 滑动起判位移：触屏手指正常滑动远超此值，轻微抖动不会误翻页。 */
const swipeThreshold = 40;
/** 左区宽度占比：点击左侧 30% 回上一页，其余前进。 */
const previousZoneRatio = 0.3;
/** 滑动结束后浏览器仍可能补发 click，用短窗口吞掉它，避免一次手势翻两页。 */
const clickSuppressMs = 350;

/**
 * 手势方向判定：按位移主轴取方向，横向与纵向都可用，
 * 投屏一体机横放、竖放都能翻页。位移过小返回 null，交给 click 处理。
 */
export function resolveSwipe(dx: number, dy: number): PageTurn | null {
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const distance = horizontal ? Math.abs(dx) : Math.abs(dy);
  if (distance < swipeThreshold) return null;
  if (horizontal) return dx < 0 ? 'next' : 'previous';
  return dy < 0 ? 'next' : 'previous';
}

/** 点击落点分区：左侧 `previousZoneRatio` 宽度内回上一页，其余前进。 */
export function resolveClickZone(offsetX: number, width: number): PageTurn {
  return width > 0 && offsetX < width * previousZoneRatio ? 'previous' : 'next';
}

/** 这些元素有自己的点击语义（链接、媒体控件、输入框、课件内嵌 H5），不参与翻页手势。 */
const gestureSkipSelector = [
  'a', 'button', 'input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]',
  'audio', 'video', 'iframe', '[data-media-toggle]', '[data-slide]',
  '.course-pdf-controls', '.course-ppt-controls',
].join(', ');

function skipsGesture(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(gestureSkipSelector);
}

/**
 * 投屏端翻页手势：水平/垂直滑动切换页面，点击按左右分区切换。
 * 只在交互态（现场预览、全屏投屏）挂载，编辑画布拖拽不受影响。
 */
export function usePageGestures({ enabled, onTurn }: {
  enabled: boolean;
  onTurn: (turn: PageTurn) => void;
}) {
  const start = useRef<{ x: number; y: number; pointerId: number } | undefined>(undefined);
  const suppressClick = useRef(false);
  const suppressTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => { if (suppressTimer.current) window.clearTimeout(suppressTimer.current); }, []);

  const onPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (!enabled || (event.pointerType === 'mouse' && event.button !== 0) || skipsGesture(event.target)) return;
    start.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
  }, [enabled]);

  const onPointerUp = useCallback((event: PointerEvent<HTMLElement>) => {
    const origin = start.current;
    start.current = undefined;
    if (!enabled || !origin || origin.pointerId !== event.pointerId) return;
    const turn = resolveSwipe(event.clientX - origin.x, event.clientY - origin.y);
    if (!turn) return;
    suppressClick.current = true;
    if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
    suppressTimer.current = window.setTimeout(() => { suppressClick.current = false; }, clickSuppressMs);
    onTurn(turn);
  }, [enabled, onTurn]);

  const onPointerCancel = useCallback(() => { start.current = undefined; }, []);

  const onClick = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!enabled || event.defaultPrevented) return;
    if (suppressClick.current) { suppressClick.current = false; return; }
    if (skipsGesture(event.target)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    onTurn(resolveClickZone(event.clientX - rect.left, rect.width));
  }, [enabled, onTurn]);

  // 投屏容器内没有需要滚动的区域，禁用浏览器自身的平移/缩放接管，
  // 否则横向滑动会被当成「后退」手势而拿不到 pointermove。
  const style: CSSProperties | undefined = enabled ? { touchAction: 'none' } : undefined;

  return { onPointerDown, onPointerUp, onPointerCancel, onClick, style };
}
