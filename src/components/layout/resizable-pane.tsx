import { useRef } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';

type Props = {
  label: string;
  min: number;
  max: number;
  value: number;
  direction?: 'left' | 'right';
  onResize: (value: number) => void;
  onResizeEnd?: (value: number) => void;
  onResizeCancel?: () => void;
  onToggle?: () => void;
  className?: string;
};

const keyboardStep = 16;

export function ResizablePane({
  label, min, max, value, direction = 'right', onResize, onResizeEnd, onResizeCancel, onToggle, className,
}: Props) {
  const drag = useRef<{ id: number; startX: number; startValue: number } | null>(null);
  const sign = direction === 'right' ? 1 : -1;
  const clamp = (width: number) => Math.max(min, Math.min(max, width));

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, startX: event.clientX, startValue: value };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id === event.pointerId) {
      onResize(clamp(active.startValue + (event.clientX - active.startX) * sign));
    }
  }

  function restore(startValue: number) {
    if (onResizeCancel) onResizeCancel();
    else onResize(startValue);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    drag.current = null;
    const next = clamp(active.startValue + (event.clientX - active.startX) * sign);
    if (event.clientX !== active.startX) {
      onResize(next);
      onResizeEnd?.(next);
    } else {
      restore(active.startValue);
    }
  }

  function cancel(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    drag.current = null;
    restore(active.startValue);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (onToggle && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      onToggle();
      return;
    }

    let requested: number;
    switch (event.key) {
      case 'Home': requested = min; break;
      case 'End': requested = max; break;
      case 'ArrowLeft': requested = value - keyboardStep * sign; break;
      case 'ArrowRight': requested = value + keyboardStep * sign; break;
      default: return;
    }
    event.preventDefault();
    if (onToggle && value === min && requested > min && event.key.startsWith('Arrow')) {
      onToggle();
      return;
    }
    const next = clamp(requested);
    if (next === value) return;
    onResize(next);
    onResizeEnd?.(next);
  }

  return (
    <div
      className={['splitter', className].filter(Boolean).join(' ')}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} 像素`}
      title={onToggle ? '拖动或用方向键调整，双击或按 Enter 折叠' : '拖动或用方向键调整'}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={keyDown}
      onDoubleClick={onToggle}
    />
  );
}
