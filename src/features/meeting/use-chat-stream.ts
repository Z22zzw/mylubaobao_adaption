import { useCallback, useEffect, useRef, useState } from 'react';

export interface ChatStreamOptions {
  /** 当前消息 id 序列（`join('|')`）：变化时统计新增条数，用户上翻时用于「N 条新消息」。 */
  ids: string;
  /** 内容签名：文本或条数变化时触发追加跟随。 */
  signature: string;
  /** 是否启用流式自动跟随（标准整卡紧凑模式关闭）。 */
  enabled?: boolean;
}

/** 用户上翻后多久无操作恢复自动跟随。 */
const IDLE_RESUME_MS = 6000;
/** 判定「已在底部」的像素容差。 */
const NEAR_BOTTOM_PX = 24;
/** 引擎写入 scrollTop 后，多久内的滚动事件视为自身触发。 */
const SELF_SCROLL_MS = 160;
/** 长内容匀速阅读速度（像素/秒），与旧分屏节奏（约 8s / 屏）接近。 */
const READ_SPEED = 90;
const TWEEN_MIN_MS = 240;
const TWEEN_MAX_MS = 520;
const JUMP_MAX_MS = 680;
/** 新增内容不超过一屏（可视高度）时快速平滑滚到底即可全部看见；超过这个比例改用匀速阅读。 */
const TWEEN_RATIO = 0.95;
/** 匀速阅读开始前的小停顿，让新消息的入场动画先露出来。 */
const READ_DELAY_MS = 120;

type Motion =
  | { mode: 'tween'; from: number; startAt: number; delay: number; duration: number }
  | { mode: 'read'; startAt: number; delay: number; lastAt: number };

interface ChatControls {
  sync(ids: string[]): void;
  jump(): void;
}

/**
 * 现场互动聊天流的滚动引擎（对齐学生端「流式追加」）：
 * - 容器为原生滚动区，消息由上而下连续累积；首屏直接贴底；
 * - 新消息到达时追加在底部：内容不足一屏则平滑滚到底；超过阈值（长回复 / 多条积压）时按阅读速度匀速滚完再停底；
 * - 用户滚轮 / 触摸上翻时停止跟随并保留阅读位置，期间新消息只累计「N 条新消息」，点一下或 6 秒无操作恢复跟随；
 * - reduced-motion 下不做动画，直接贴底。
 */
export function useChatStream({ ids, signature, enabled = true }: ChatStreamOptions) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pending, setPending] = useState(0);
  const controlsRef = useRef<ChatControls | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const el = scrollRef.current;
    if (!el) return;
    let known: Set<string> | null = null;
    let follow = true;
    let pendingCount = 0;
    let raf = 0;
    let idleTimer = 0;
    let motion: Motion | null = null;
    let selfWriteAt = 0;

    const currentMax = () => Math.max(0, el.scrollHeight - el.clientHeight);
    const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const stopMotion = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      motion = null;
    };
    const clearIdle = () => {
      if (idleTimer) { window.clearTimeout(idleTimer); idleTimer = 0; }
    };
    const writeTop = (top: number) => {
      const next = Math.max(0, Math.min(currentMax(), Math.round(top)));
      if (next === el.scrollTop) return;
      selfWriteAt = performance.now();
      el.scrollTop = next;
    };
    const setFollow = (next: boolean) => {
      follow = next;
      if (next && pendingCount) {
        pendingCount = 0;
        setPending(0);
      }
    };
    const scheduleIdle = () => {
      clearIdle();
      idleTimer = window.setTimeout(() => {
        idleTimer = 0;
        setFollow(true);
        begin('jump');
      }, IDLE_RESUME_MS);
    };

    const tick = () => {
      raf = 0;
      if (!motion) return;
      const now = performance.now();
      if (now < motion.startAt + motion.delay) {
        if (motion.mode === 'read') motion.lastAt = now;
        raf = requestAnimationFrame(tick);
        return;
      }
      const max = currentMax();
      if (motion.mode === 'tween') {
        const t = Math.min(1, (now - motion.startAt - motion.delay) / Math.max(1, motion.duration));
        const eased = 1 - (1 - t) ** 3;
        writeTop(motion.from + (max - motion.from) * eased);
        if (t >= 1) { motion = null; return; }
      } else {
        const dt = Math.min(64, Math.max(0, now - motion.lastAt));
        motion.lastAt = now;
        const next = Math.min(max, el.scrollTop + (READ_SPEED * dt) / 1000);
        writeTop(next);
        if (next >= max - 0.5) { motion = null; return; }
      }
      raf = requestAnimationFrame(tick);
    };

    /** follow：内容追加后的跟随（短则平滑、长则匀速阅读）；jump：用户点「新消息」或空闲恢复，快速滑到底。 */
    const begin = (kind: 'follow' | 'jump') => {
      stopMotion();
      const max = currentMax();
      const dist = max - el.scrollTop;
      if (dist <= 0.5) return;
      if (reduced()) { writeTop(max); return; }
      const now = performance.now();
      if (kind === 'jump') {
        motion = { mode: 'tween', from: el.scrollTop, startAt: now, delay: 0,
          duration: Math.min(JUMP_MAX_MS, TWEEN_MIN_MS + dist * 0.25) };
      } else if (dist <= Math.max(1, el.clientHeight) * TWEEN_RATIO) {
        motion = { mode: 'tween', from: el.scrollTop, startAt: now, delay: 0,
          duration: Math.min(TWEEN_MAX_MS, TWEEN_MIN_MS + dist * 0.4) };
      } else {
        motion = { mode: 'read', startAt: now, delay: READ_DELAY_MS, lastAt: now };
      }
      raf = requestAnimationFrame(tick);
    };

    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < 1) return;
      stopMotion();
      setFollow(false);
      scheduleIdle();
    };
    const onTouchMove = () => {
      stopMotion();
      setFollow(false);
      scheduleIdle();
    };
    const onScroll = () => {
      if (performance.now() - selfWriteAt < SELF_SCROLL_MS) return;
      if (currentMax() - el.scrollTop <= NEAR_BOTTOM_PX) {
        clearIdle();
        stopMotion();
        setFollow(true);
      } else if (follow) {
        setFollow(false);
        scheduleIdle();
      } else {
        scheduleIdle();
      }
    };

    const sync = (nextIds: string[]) => {
      if (!known) {
        known = new Set(nextIds);
        follow = true;
        stopMotion();
        writeTop(currentMax());
        return;
      }
      let added = 0;
      for (const id of nextIds) if (!known.has(id)) added += 1;
      known = new Set(nextIds);
      if (follow) {
        begin('follow');
      } else if (added) {
        pendingCount += added;
        setPending(pendingCount);
      }
    };
    const jump = () => {
      clearIdle();
      stopMotion();
      setFollow(true);
      begin('jump');
    };
    controlsRef.current = { sync, jump };

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(() => {
      // 容器尺寸变化（全屏 / 布局切换）：跟随中保持贴底，不打断正在进行的滚动。
      if (!follow) return;
      if (motion) { stopMotion(); writeTop(currentMax()); return; }
      writeTop(currentMax());
    });
    observer.observe(el);

    return () => {
      controlsRef.current = null;
      stopMotion();
      clearIdle();
      observer.disconnect();
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('scroll', onScroll);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    controlsRef.current?.sync(ids ? ids.split('|') : []);
  }, [signature, ids, enabled]);

  const jumpToLatest = useCallback(() => {
    controlsRef.current?.jump();
  }, []);

  return { scrollRef, pending, jumpToLatest };
}
