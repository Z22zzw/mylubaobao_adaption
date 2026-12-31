import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DanmakuMessage, DanmakuPlayback } from '../../contracts/interaction.ts';
import type { NodeOptions } from '../../contracts/layout.ts';

const travel: Keyframe[] = [
  { transform: 'translateX(var(--danmaku-travel))', visibility: 'visible' },
  { transform: 'translateX(-100%)', visibility: 'hidden' },
];
const clockToleranceMs = 250;
const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

/** 系统消息（入场欢迎等）自带「鲁宝宝」小标识，普通弹幕保持原文。 */
function systemBadge(system?: DanmakuMessage['system']) {
  if (system === 'welcome' || system === 'reply') return '鲁宝宝';
  return undefined;
}

export function CanvasDanmaku({ style = 'text', text, playback, system }: {
  style?: NodeOptions['danmakuStyle'];
  text: string;
  playback?: DanmakuPlayback | null;
  /** 系统弹幕类型：welcome 入场欢迎（reply 为历史保留，鲁宝宝回复不再进弹幕）；为空表示普通观众弹幕。 */
  system?: DanmakuMessage['system'];
}) {
  const message = useRef<HTMLSpanElement>(null);
  const timeline = useRef<{ animation: Animation; paused: boolean | null } | null>(null);
  const duration = playback?.durationMs;
  const elapsed = playback?.elapsedMs ?? 0;
  const paused = playback?.paused ?? false;
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia(reducedMotionQuery).matches);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(reducedMotionQuery);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  useLayoutEffect(() => {
    const element = message.current;
    // 减少动效：直接静态展示最新一条，不创建滚动动画。
    if (!element || duration === undefined || reduced) return;
    const animation = element.animate(travel, { duration, fill: 'both' });
    animation.pause();
    timeline.current = { animation, paused: null };
    return () => { animation.cancel(); timeline.current = null; };
  }, [duration, reduced]);

  useLayoutEffect(() => {
    const current = timeline.current;
    if (!current) return;
    const { animation } = current;
    const phaseChanged = current.paused !== paused;
    if (animation.playState === 'finished' && !phaseChanged) return;
    const localTime = typeof animation.currentTime === 'number' ? animation.currentTime : 0;
    if (phaseChanged && paused) animation.pause();
    if (phaseChanged || paused || Math.abs(localTime - elapsed) > clockToleranceMs) animation.currentTime = elapsed;
    if (phaseChanged && !paused) animation.play();
    current.paused = paused;
  }, [duration, elapsed, paused]);

  const badge = systemBadge(system);
  const welcome = system === 'welcome' ? /^(欢迎)(@[^\s@]+?)(进入[\s\S]*)$/.exec(text.trim()) : null;
  return (
    <div className={'canvas-danmaku danmaku-' + style} data-live={!!playback}
      data-sequence={playback?.message.sequence} data-bot={system ? 'true' : undefined}
      data-system={system ?? undefined} data-reduced={reduced || undefined}>
      <span ref={message} className="canvas-danmaku-message" dir="auto">
        {badge && <span className="canvas-danmaku-badge" aria-hidden="true">{badge}</span>}
        {welcome
          ? <>{welcome[1]}<span className="canvas-danmaku-mention">{welcome[2]}</span>{welcome[3]}</>
          : text}
      </span>
    </div>
  );
}
