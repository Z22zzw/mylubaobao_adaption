import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { TextStyle } from '../../contracts/layout.ts';

/**
 * 字级流式文本：按字符拆分，每个新增字符独立入场（透明度 + 位移 + 模糊）。
 * 稳定 key = 字符在文本中的绝对下标；文本前缀追加时旧字符 key 不变，
 * React 只挂载新增字符，旧字不会重新播放动画（避免整行重闪）。
 *
 * stablePrefixLen 标记「识别器已锁定、不会再改」的字符。锁定段正常显示，
 * 未锁定段以更淡的色示人——用户据此知道哪部分还可能被纠错覆写。
 */
export function StreamingText({ text, className, style, stablePrefixLen }: {
  text: string;
  className?: string;
  style?: CSSProperties;
  stablePrefixLen?: number;
}) {
  const chars = Array.from(text);
  // 后端给的是 UTF-16 长度，字符数组按码点切分；先切子串再数码点，两者口径才一致。
  const lockedChars = stablePrefixLen === undefined || stablePrefixLen >= text.length
    ? chars.length
    : Array.from(text.slice(0, Math.max(0, stablePrefixLen))).length;
  return (
    <span className={className ? 'stream-text ' + className : 'stream-text'} style={style}>
      {chars.map((char, index) => (
        <span className="stream-char" key={index} data-pending={index >= lockedChars ? 'true' : undefined}>
          {char}
        </span>
      ))}
    </span>
  );
}

/**
 * 纪要批量流式文本：单个文本节点；默认 0 延迟＝内容一到就整段上屏。
 * 需要节拍时显式传 durationMs，总时长封顶，避免逐字 span 造成重排、模糊滤镜与换行切割。
 * 新文本若是旧文本的续写则从断点继续，否则重置；中途更新以当前已显示文本为基准。
 */
export function BatchStreamText({ text, className, style, durationMs = 0 }: {
  text: string;
  className?: string;
  style?: CSSProperties;
  durationMs?: number;
}) {
  const [visible, setVisible] = useState('');
  const [done, setDone] = useState(() => !text);
  const visibleRef = useRef('');

  useEffect(() => {
    const target = Array.from(text);
    if (!target.length) {
      visibleRef.current = '';
      setVisible('');
      setDone(true);
      return;
    }
    // 毫秒级路径：不排队、不逐帧、不出现光标闪动，新内容一次整段呈现（首字即整段）。
    if (durationMs <= 0) {
      visibleRef.current = text;
      setVisible(text);
      setDone(true);
      return;
    }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      visibleRef.current = text;
      setVisible(text);
      setDone(true);
      return;
    }
    const current = Array.from(visibleRef.current);
    const isAppend = target.length >= current.length && current.every((char, index) => char === target[index]);
    const start = isAppend ? current.length : 0;
    if (start >= target.length) {
      visibleRef.current = text;
      setVisible(text);
      setDone(true);
      return;
    }

    setDone(false);
    const frames = Math.max(1, Math.round(durationMs / 16));
    const perFrame = Math.max(6, Math.ceil((target.length - start) / frames));
    let index = start;
    let frame = 0;
    const tick = () => {
      index = Math.min(target.length, index + perFrame);
      const next = target.slice(0, index).join('');
      visibleRef.current = next;
      setVisible(next);
      if (index < target.length) frame = requestAnimationFrame(tick);
      else setDone(true);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [text, durationMs]);

  return (
    <span className={className ? 'batch-stream ' + className : 'batch-stream'} style={style}>
      {visible}
      {!done && <i className="batch-stream-caret" aria-hidden="true" />}
    </span>
  );
}

/** 清除定时器并返回新的定时器句柄，避免重复计时器叠加。 */
function resetTimer(ref: { current: number }, callback: () => void, delay: number) {
  if (ref.current) window.clearTimeout(ref.current);
  ref.current = window.setTimeout(callback, delay);
}

/**
 * 单行呼吸感实时流式字幕。
 * - 强制单行、固定高度，字数超限后新字从右侧进入、旧字向左推出并由 mask 淡出。
 * - 新增字符绑定 300ms cubic-bezier 入场；稳定 key 保证旧字不重复动画。
 * - 输出中右侧 6px 光点 1.8s 呼吸；字幕文本 3s 轻微呼吸；2.5s 无新字转为静默。
 * 仅对 transform / opacity 做动画，不触发重排。
 */
export function BreathingCaption({ text, style, streaming, final, stablePrefixLen }: {
  text: string;
  style: TextStyle;
  streaming?: boolean;
  final?: boolean;
  /** 已锁定不再覆写的字符前缀长度；缺省表示整段都已确定。 */
  stablePrefixLen?: number;
}) {
  const full = text ?? '';
  const [active, setActive] = useState(false);
  const timer = useRef(0);
  const previous = useRef(full);

  // 每次文本增长都延长活跃窗口；无新字 2.5s 后平滑转静默。
  useEffect(() => {
    if (!full) { setActive(false); return; }
    setActive(true);
    resetTimer(timer, () => setActive(false), 2500);
    previous.current = full;
  }, [full]);

  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);

  // 无衬线体 + 跟随统一字重设置；字号、颜色沿用节点样式。
  const textStyle: CSSProperties = {
    fontFamily: style.family === 'serif'
      ? 'Georgia, "Songti SC", serif'
      : 'Inter, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
    fontSize: style.size,
    color: style.color,
    fontWeight: style.weight ?? (style.bold ? 700 : 500),
    letterSpacing: style.spacing ? style.spacing + 'px' : '0.02em',
    textDecoration: style.underline ? 'underline' : undefined,
  };

  const state = final && !streaming ? 'final' : active || streaming ? 'streaming' : 'idle';
  return (
    <div className="breathing-caption" data-state={state} style={textStyle} aria-live="polite">
      <div className="breathing-caption-viewport">
        <StreamingText text={full} className="breathing-caption-track" stablePrefixLen={streaming ? stablePrefixLen : undefined} />
      </div>
      <span className="breathing-caption-dot" aria-hidden="true" />
    </div>
  );
}
