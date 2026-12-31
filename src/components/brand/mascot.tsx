import { useEffect, useRef } from 'react';
import './mascot.css';

/**
 * 鲁宝宝交互形象：九层素材（底图 / 瞳孔 / 眼睑 / 双眉 / 三张嘴 / 笑眼）+ 两片腮红。
 * 纯原生 rAF：视线跟随（指数插值）、头部阻尼弹簧、随机眨眼、五种表情与点击大笑。
 * 整块 aria-hidden，不抢焦点；prefers-reduced-motion 下只留平静静帧。
 */

const cdnBase = (import.meta.env.VITE_CDN_BASE ?? '').replace(/\/+$/, '');
const asset = (name: string) => `${cdnBase}/avatars/bot/${name}.webp`;

const EYE_Y = 344.8 / 512;
const MAX_GX = 7.6;
const MAX_GY = 5.8;
const REACH_X = 480;
const REACH_Y = 400;
const EYE_TAU = 0.065;
const HEAD_K = 92;
const HEAD_C = 11.8;
const TILT_X = 10;
const TILT_Y = 15;
const TILT_Z = 4.5;
const SHIFT_X = 8;
const SHIFT_Y = 4.5;
const IDLE_DELAY = 1800;
const BLINK_CLOSE = 70;
const BLINK_HOLD = 30;
const BLINK_OPEN = 110;
const BLINK_GAP = 60;
const EXPR_TAU = 0.06;

type ExprKind = 'calm' | 'curious' | 'happy' | 'laugh' | 'surprise';
const EXPR: Record<ExprKind, {
  smile: number; grin: number; o: number; browUp: number; browAsym: number; squint: number; happy: number; blush: number; lift: number;
}> = {
  calm: { smile: 1, grin: 0, o: 0, browUp: 0, browAsym: 0, squint: 0, happy: 0, blush: 0.25, lift: 0 },
  curious: { smile: 1, grin: 0, o: 0, browUp: 1.6, browAsym: 1, squint: 0, happy: 0, blush: 0.35, lift: 0 },
  happy: { smile: 0, grin: 1, o: 0, browUp: 4.2, browAsym: 0, squint: 0.55, happy: 0, blush: 0.65, lift: 1.5 },
  laugh: { smile: 0, grin: 1, o: 0, browUp: 5.6, browAsym: 0, squint: 0, happy: 1, blush: 1, lift: 2.2 },
  surprise: { smile: 0, grin: 0, o: 1, browUp: 7.2, browAsym: 0, squint: 0, happy: 0, blush: 0.1, lift: 1.0 },
};
const EXPR_KEYS = ['smile', 'grin', 'o', 'browUp', 'browAsym', 'squint', 'happy', 'blush', 'lift'] as const;
type ExprKey = typeof EXPR_KEYS[number];

interface BlinkSeg { d: number; a: number; b: number; ease: 'in' | 'lin' | 'out' }

export function Mascot({ className = '' }: { className?: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bounceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const bounce = bounceRef.current;

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');

    const state = { ex: 0, ey: 0, hx: 0, hy: 0, vx: 0, vy: 0 };
    const pointer = { x: 0, y: 0 };
    const target = { x: 0, y: 0 };
    let pointerActive = false;
    let lastMove = -Infinity;
    let idleSince: number | null = null;
    let glance: { x: number; y: number; until: number } | null = null;
    let nextGlanceAt = 0;
    let open = 1;
    let blink: { t0: number; segs: BlinkSeg[]; total: number } | null = null;
    let nextBlinkAt = performance.now() + 1800 + Math.random() * 1200;
    let hover = false;
    let laughUntil = 0;
    let surpriseUntil = 0;
    let rafId = 0;
    let prevT = 0;
    let disposed = false;
    const last: Record<string, string> = {};
    const exprCur: Record<ExprKey, number> = { ...EXPR.calm };

    const setVar = (name: string, value: number, key: string) => {
      const v = value.toFixed(3);
      if (last[key] === v) return;
      last[key] = v;
      root.style.setProperty(name, v);
    };

    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || !finePointer.matches) { hover = false; return; }
      const r = root.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height * EYE_Y;
      pointer.x = Math.tanh(((event.clientX - cx) / REACH_X) * 1.05);
      pointer.y = Math.tanh((event.clientY - cy) / REACH_Y);
      pointerActive = true;
      lastMove = performance.now();
      hover = event.clientX >= r.left - 12 && event.clientX <= r.right + 12 &&
        event.clientY >= r.top - 12 && event.clientY <= r.bottom + 12;
    };
    const onLeave = () => { pointerActive = false; hover = false; };

    const idleTarget = (now: number) => {
      if (!glance && now >= nextGlanceAt) {
        const side = Math.random() < 0.5 ? -1 : 1;
        glance = {
          x: side * (0.42 + Math.random() * 0.34),
          y: (Math.random() * 2 - 1) * 0.42,
          until: now + 650 + Math.random() * 900,
        };
      }
      if (glance) {
        if (now < glance.until) { target.x = glance.x; target.y = glance.y; return; }
        glance = null;
        nextGlanceAt = now + 2200 + Math.random() * 2800;
      }
      const w = (now - (idleSince ?? now)) / 1000;
      target.x = Math.sin(w * 0.9) * 0.10 + Math.sin(w * 0.37 + 1.2) * 0.05;
      target.y = Math.cos(w * 0.7) * 0.07 + Math.sin(w * 0.41 + 0.4) * 0.03;
    };

    const startBlink = (double: boolean) => {
      const segs: BlinkSeg[] = [
        { d: BLINK_CLOSE, a: 1, b: 0, ease: 'in' },
        { d: BLINK_HOLD, a: 0, b: 0, ease: 'lin' },
        { d: BLINK_OPEN, a: 0, b: 1, ease: 'out' },
      ];
      if (double) {
        segs.push(
          { d: BLINK_GAP, a: 1, b: 1, ease: 'lin' },
          { d: BLINK_CLOSE, a: 1, b: 0, ease: 'in' },
          { d: BLINK_HOLD, a: 0, b: 0, ease: 'lin' },
          { d: BLINK_OPEN, a: 0, b: 1, ease: 'out' },
        );
      }
      blink = { t0: performance.now(), segs, total: segs.reduce((sum, g) => sum + g.d, 0) };
    };
    const advanceBlink = (now: number) => {
      if (!blink) return 1;
      const t = now - blink.t0;
      if (t >= blink.total) { blink = null; return 1; }
      let acc = 0;
      for (const g of blink.segs) {
        if (t <= acc + g.d) {
          let p = (t - acc) / g.d;
          if (g.ease === 'in') p = p * p;
          else if (g.ease === 'out') p = 1 - (1 - p) * (1 - p);
          return g.a + (g.b - g.a) * p;
        }
        acc += g.d;
      }
      return 1;
    };

    const frame = (now: number) => {
      rafId = requestAnimationFrame(frame);
      const dt = Math.min(0.05, Math.max(0.001, (now - prevT) / 1000));
      prevT = now;

      const usingPointer = pointerActive && now - lastMove < IDLE_DELAY;
      if (usingPointer) {
        if (idleSince !== null && now - idleSince > 3500) surpriseUntil = now + 560;
        target.x = pointer.x;
        target.y = pointer.y;
        idleSince = null;
        glance = null;
      } else {
        if (idleSince === null) {
          idleSince = now;
          nextGlanceAt = now + 1300 + Math.random() * 1500;
          glance = null;
        }
        idleTarget(now);
      }

      const ke = 1 - Math.exp(-dt / EYE_TAU);
      state.ex += (target.x - state.ex) * ke;
      state.ey += (target.y - state.ey) * ke;

      const h = dt / 2;
      for (let s = 0; s < 2; s++) {
        state.vx += ((target.x - state.hx) * HEAD_K - state.vx * HEAD_C) * h;
        state.vy += ((target.y - state.hy) * HEAD_K - state.vy * HEAD_C) * h;
        state.hx += state.vx * h;
        state.hy += state.vy * h;
      }

      if (!blink && now >= nextBlinkAt) {
        startBlink(Math.random() < 0.15);
        nextBlinkAt = now + 2400 + Math.random() * 2600;
      }
      open = advanceBlink(now);

      let exprName: ExprKind = 'calm';
      if (now < laughUntil) exprName = 'laugh';
      else if (now < surpriseUntil) exprName = 'surprise';
      else if (hover) exprName = 'happy';
      else if (glance && now < glance.until) exprName = 'curious';
      const ex = EXPR[exprName];
      const asym = exprName === 'curious' ? (glance && glance.x < 0 ? -1 : 1) : ex.browAsym;
      const kx = 1 - Math.exp(-dt / EXPR_TAU);
      for (const key of EXPR_KEYS) {
        const tv = key === 'browAsym' ? asym : ex[key];
        exprCur[key] += (tv - exprCur[key]) * kx;
      }

      setVar('--gx', state.ex * MAX_GX, 'gx');
      setVar('--gy', state.ey * MAX_GY, 'gy');
      setVar('--rx', -state.hy * TILT_X - exprCur.lift, 'rx');
      setVar('--ry', state.hx * TILT_Y, 'ry');
      setVar('--rz', state.hx * TILT_Z, 'rz');
      setVar('--tx', state.hx * SHIFT_X, 'tx');
      setVar('--ty', state.hy * SHIFT_Y, 'ty');
      setVar('--open', open * (1 - exprCur.squint * 0.28), 'open');
      setVar('--smile', exprCur.smile, 'smile');
      setVar('--grin', exprCur.grin, 'grin');
      setVar('--o', exprCur.o, 'o');
      setVar('--happy', exprCur.happy, 'happy');
      setVar('--bl-y', -(exprCur.browUp - exprCur.browAsym * 0.5), 'bly');
      setVar('--bl-r', exprCur.browAsym * 1.6, 'blr');
      setVar('--br-y', -(exprCur.browUp + exprCur.browAsym * 2.4), 'bry');
      setVar('--br-r', -exprCur.browAsym * 3.0, 'brr');
      setVar('--blush', exprCur.blush, 'blush');
    };

    const stop = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      blink = null;
      state.ex = state.ey = state.hx = state.hy = state.vx = state.vy = 0;
      idleSince = null;
      glance = null;
      hover = false;
      laughUntil = 0;
      surpriseUntil = 0;
      for (const key of EXPR_KEYS) exprCur[key] = EXPR.calm[key];
      setVar('--gx', 0, 'gx'); setVar('--gy', 0, 'gy');
      setVar('--rx', 0, 'rx'); setVar('--ry', 0, 'ry'); setVar('--rz', 0, 'rz');
      setVar('--tx', 0, 'tx'); setVar('--ty', 0, 'ty');
      setVar('--open', 1, 'open');
      setVar('--smile', 1, 'smile'); setVar('--grin', 0, 'grin'); setVar('--o', 0, 'o');
      setVar('--happy', 0, 'happy');
      setVar('--bl-y', 0, 'bly'); setVar('--bl-r', 0, 'blr');
      setVar('--br-y', 0, 'bry'); setVar('--br-r', 0, 'brr');
      setVar('--blush', EXPR.calm.blush, 'blush');
    };
    const start = () => {
      if (rafId || disposed) return;
      prevT = performance.now();
      nextBlinkAt = prevT + 1800 + Math.random() * 1200;
      rafId = requestAnimationFrame(frame);
    };
    const syncMotion = () => { if (reduce.matches) stop(); else start(); };

    const onVisibility = () => {
      if (document.hidden) { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } }
      else syncMotion();
    };
    const onClick = () => {
      if (reduce.matches) return;
      laughUntil = performance.now() + 950;
      if (bounce && bounce.animate) {
        bounce.animate([
          { transform: 'translateY(0) scale(1)' },
          { transform: 'translateY(-7px) scale(1.035)', offset: 0.38 },
          { transform: 'translateY(0) scale(1)' },
        ], { duration: 420, easing: 'cubic-bezier(.34,1.56,.64,1)' });
      }
      if (!blink) startBlink(true);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onMove, { passive: true });
    document.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
    document.addEventListener('visibilitychange', onVisibility);
    root.addEventListener('click', onClick);
    if (reduce.addEventListener) reduce.addEventListener('change', syncMotion);
    syncMotion();

    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onMove);
      document.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('blur', onLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      root.removeEventListener('click', onClick);
      if (reduce.removeEventListener) reduce.removeEventListener('change', syncMotion);
    };
  }, []);

  return (
    <div ref={rootRef} className={`mascot${className ? ` ${className}` : ''}`} aria-hidden="true">
      <span className="mascot-rings" />
      <span className="mascot-shadow" />
      <div className="mascot-body">
        <div className="mascot-bounce" ref={bounceRef}>
          <div className="mascot-float">
            <img className="mascot-layer mascot-base" src={asset('bot-base')} alt="" draggable={false} />
            <span className="mascot-blush mascot-blush--l" />
            <span className="mascot-blush mascot-blush--r" />
            <span className="eye-win eye-win--l">
              <img className="mascot-layer mascot-pupils" src={asset('bot-pupils')} alt="" draggable={false} />
            </span>
            <span className="eye-win eye-win--r">
              <img className="mascot-layer mascot-pupils" src={asset('bot-pupils')} alt="" draggable={false} />
            </span>
            <span className="lid-win lid-win--l">
              <img className="mascot-layer mascot-lid" src={asset('bot-lid')} alt="" draggable={false} />
            </span>
            <span className="lid-win lid-win--r">
              <img className="mascot-layer mascot-lid" src={asset('bot-lid')} alt="" draggable={false} />
            </span>
            <img className="mascot-layer mascot-happy" src={asset('bot-eyes-happy')} alt="" draggable={false} />
            <span className="mascot-brow mascot-brow--l">
              <img className="mascot-brow-img" src={asset('bot-brow-l')} alt="" draggable={false} />
            </span>
            <span className="mascot-brow mascot-brow--r">
              <img className="mascot-brow-img" src={asset('bot-brow-r')} alt="" draggable={false} />
            </span>
            <img className="mascot-layer mascot-mouth mascot-mouth--smile" src={asset('bot-mouth-smile')} alt="" draggable={false} />
            <img className="mascot-layer mascot-mouth mascot-mouth--grin" src={asset('bot-mouth-grin')} alt="" draggable={false} />
            <img className="mascot-layer mascot-mouth mascot-mouth--o" src={asset('bot-mouth-o')} alt="" draggable={false} />
          </div>
        </div>
      </div>
    </div>
  );
}
