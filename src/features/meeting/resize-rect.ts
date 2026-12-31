import { clampRect } from '../../contracts/layout.ts';
import type { CanvasLayout, LayoutRect } from '../../contracts/layout.ts';

/** 8 方向锚点：四角 + 上下左右中点。 */
export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** 锚点拖拽时的最小尺寸，避免缩到不可见或除零。 */
export const RESIZE_MIN_W = 40;
export const RESIZE_MIN_H = 32;

/**
 * 8 方向缩放核心。约束：
 * - 中点锚点只改一个维度；角点同时改两个。
 * - 动左/上时锚定对侧（右/下）坐标，杜绝漂移；动右/下时锚定左上。
 * - 对侧边缘绝对固定；不触碰 style，字号始终由调用方/style.size 决定。
 * - dx/dy 必须是已经除以 canvasZoom 的画布逻辑位移。
 */
export function newRect(original: LayoutRect, dx: number, dy: number, layout: CanvasLayout, handle?: ResizeHandle): LayoutRect {
  if (!handle) return clampRect({ ...original, x: original.x + dx, y: original.y + dy }, layout);
  const west = handle.endsWith('w');
  const east = handle.endsWith('e');
  const north = handle.startsWith('n');
  const south = handle.startsWith('s');
  const right = original.x + original.width;
  const bottom = original.y + original.height;
  let x = original.x;
  let y = original.y;
  let width = original.width;
  let height = original.height;
  if (west) {
    // 右边缘固定：只改 x 与 width，对侧不动。
    x = Math.max(0, Math.min(right - RESIZE_MIN_W, original.x + dx));
    width = right - x;
  } else if (east) {
    // 左边缘固定：x 不动，只改 width。
    width = Math.max(RESIZE_MIN_W, Math.min(layout.width - x, width + dx));
  }
  if (north) {
    // 下边缘固定：只改 y 与 height。
    y = Math.max(0, Math.min(bottom - RESIZE_MIN_H, original.y + dy));
    height = bottom - y;
  } else if (south) {
    // 上边缘固定：y 不动，只改 height。
    height = Math.max(RESIZE_MIN_H, Math.min(layout.height - y, height + dy));
  }
  return clampRect({ x, y, width, height }, layout);
}


/** 默认网格的四边安全外边距：拖动/缩放时作为吸附线，避免贴边破坏版式。 */
export const canvasSafeMargin = 24;

/** 对齐参考线：axis=x 表示竖线（按 x 对齐），axis=y 表示横线。 */
export interface SnapGuide { axis: 'x' | 'y'; at: number }
export interface SnapResult { rect: LayoutRect; guides: SnapGuide[] }
export interface SnapTargetNode { id: string; enabled?: boolean; rect: LayoutRect }

function axisTargets(layout: CanvasLayout, nodes: readonly SnapTargetNode[], id: string) {
  const margin = Math.min(canvasSafeMargin, layout.width / 4, layout.height / 4);
  const xs = new Set<number>([0, margin, layout.width / 2, layout.width - margin, layout.width]);
  const ys = new Set<number>([0, margin, layout.height / 2, layout.height - margin, layout.height]);
  for (const node of nodes) {
    if (node.id === id || node.enabled === false) continue;
    const { x, y, width, height } = node.rect;
    xs.add(x); xs.add(x + width / 2); xs.add(x + width);
    ys.add(y); ys.add(y + height / 2); ys.add(y + height);
  }
  return { xs, ys };
}

function nearestSnap(anchors: number[], targets: Set<number>, threshold: number) {
  let best: { delta: number; at: number } | null = null;
  for (const anchor of anchors) {
    for (const target of targets) {
      const delta = target - anchor;
      if (Math.abs(delta) > threshold) continue;
      if (!best || Math.abs(delta) < Math.abs(best.delta)) best = { delta, at: target };
    }
  }
  return best;
}

/**
 * 拖动吸附：模块的左/中/右、上/中/下分别吸附到画布边缘、画布中线和其他模块的对齐线。
 * 阈值是画布逻辑像素（由调用方按当前缩放换算），返回最终矩形与需要高亮的参考线。
 */
export function snapMoveRect(
  original: LayoutRect, dx: number, dy: number, layout: CanvasLayout,
  nodes: readonly SnapTargetNode[], id: string, threshold: number,
): SnapResult {
  const moved = newRect(original, dx, dy, layout);
  const { xs, ys } = axisTargets(layout, nodes, id);
  const guides: SnapGuide[] = [];
  let x = moved.x;
  let y = moved.y;
  const snapX = nearestSnap([moved.x, moved.x + moved.width / 2, moved.x + moved.width], xs, threshold);
  if (snapX) {
    const candidate = clampRect({ ...moved, x: moved.x + snapX.delta }, layout);
    if (candidate.x === moved.x + snapX.delta) {
      x = candidate.x;
      guides.push({ axis: 'x', at: snapX.at });
    }
  }
  const snapY = nearestSnap([moved.y, moved.y + moved.height / 2, moved.y + moved.height], ys, threshold);
  if (snapY) {
    const candidate = clampRect({ ...moved, y: moved.y + snapY.delta }, layout);
    if (candidate.y === moved.y + snapY.delta) {
      y = candidate.y;
      guides.push({ axis: 'y', at: snapY.at });
    }
  }
  return { rect: { ...moved, x, y }, guides };
}

/** 缩放吸附：只吸附正在移动的那条（或两条）边，固定边绝不动。 */
export function snapResizeRect(
  original: LayoutRect, dx: number, dy: number, layout: CanvasLayout,
  nodes: readonly SnapTargetNode[], id: string, handle: ResizeHandle, threshold: number,
): SnapResult {
  const base = newRect(original, dx, dy, layout, handle);
  const { xs, ys } = axisTargets(layout, nodes, id);
  const guides: SnapGuide[] = [];
  let adjustX = 0;
  let adjustY = 0;
  if (handle.includes('e') || handle.includes('w')) {
    const edge = handle.includes('e') ? base.x + base.width : base.x;
    const snap = nearestSnap([edge], xs, threshold);
    if (snap) adjustX = snap.delta;
  }
  if (handle.includes('n') || handle.includes('s')) {
    const edge = handle.includes('s') ? base.y + base.height : base.y;
    const snap = nearestSnap([edge], ys, threshold);
    if (snap) adjustY = snap.delta;
  }
  const adjusted = newRect(original, dx + adjustX, dy + adjustY, layout, handle);
  if (adjustX) {
    const edge = handle.includes('e') ? adjusted.x + adjusted.width : adjusted.x;
    const target = handle.includes('e') ? base.x + base.width + adjustX : base.x + adjustX;
    if (edge === target) guides.push({ axis: 'x', at: target });
  }
  if (adjustY) {
    const edge = handle.includes('s') ? adjusted.y + adjusted.height : adjusted.y;
    const target = handle.includes('s') ? base.y + base.height + adjustY : base.y + adjustY;
    if (edge === target) guides.push({ axis: 'y', at: target });
  }
  return { rect: adjusted, guides };
}

export interface ProportionalOptions {
  /** 锁定宽高比（宽 / 高）；缺省沿用 original 的宽高比。 */
  ratio?: number;
  /** 额外缩放上下限（用于字号范围约束，优先级低于画布边界）。 */
  minScale?: number;
  maxScale?: number;
}

export interface ProportionalResult {
  rect: LayoutRect;
  /** 相对 original 宽度的缩放倍数。 */
  scale: number;
}

/**
 * 等比缩放（选框与内容同比例变化，杜绝留白与漂移）：
 * - 角点：锚定对侧角；
 * - 上/下边中点：锚定对侧边，水平保持中心；
 * - 左/右边中点：锚定对侧边，垂直保持中心；
 * - ratio 可指定锁定比例（课件内容原始比例 / 二维码 1:1），缺省为 original 比例；
 * - 不越出画布、不小于最小尺寸；minScale/maxScale 用于把字号限制在可取值内。
 */
export function proportionalRect(
  original: LayoutRect, dx: number, dy: number, layout: CanvasLayout, handle: ResizeHandle,
  options: ProportionalOptions = {},
): ProportionalResult {
  const locked = options.ratio !== undefined && Number.isFinite(options.ratio) && options.ratio > 0
    ? Math.min(20, Math.max(0.05, options.ratio)) : original.width / original.height;
  const west = handle.includes('w');
  const east = handle.includes('e');
  const north = handle.includes('n');
  const south = handle.includes('s');
  const corner = (west || east) && (north || south);
  const base = newRect(original, dx, dy, layout, handle);
  let scale: number;
  if (corner) {
    const byWidth = base.width / (original.height * locked);
    const byHeight = base.height / original.height;
    scale = Math.abs(byWidth - 1) >= Math.abs(byHeight - 1) ? byWidth : byHeight;
  } else if (north || south) {
    scale = base.height / original.height;
  } else {
    scale = base.width / (original.height * locked);
  }
  const centerX = original.x + original.width / 2;
  const centerY = original.y + original.height / 2;
  const anchorX = west ? original.x + original.width : original.x;
  const anchorY = north ? original.y + original.height : original.y;
  let maxWidth: number;
  let maxHeight: number;
  const placeX = (width: number) => (corner || east || west ? (west ? anchorX - width : anchorX) : Math.round(centerX - width / 2));
  const placeY = (height: number) => (corner || north || south ? (north ? anchorY - height : anchorY) : Math.round(centerY - height / 2));
  if (corner) {
    maxWidth = west ? anchorX : layout.width - anchorX;
    maxHeight = north ? anchorY : layout.height - anchorY;
  } else if (north || south) {
    // 垂直边：主方向锚定对侧边；水平居中为软约束，贴画布边缘时由 clampRect 贴边而非阻止缩放。
    maxWidth = layout.width;
    maxHeight = north ? anchorY : layout.height - anchorY;
  } else {
    maxWidth = west ? anchorX : layout.width - anchorX;
    maxHeight = layout.height;
  }
  const geometricLow = Math.max(RESIZE_MIN_W / (original.height * locked), RESIZE_MIN_H / original.height);
  const geometricHigh = Math.min(maxWidth / (original.height * locked), maxHeight / original.height);
  const low = Math.max(geometricLow, options.minScale ?? 0);
  const high = Math.max(low, Math.min(geometricHigh, options.maxScale ?? Number.POSITIVE_INFINITY));
  scale = Math.min(Math.max(scale, low), high);
  const width = Math.max(RESIZE_MIN_W, Math.round(original.height * scale * locked));
  const height = Math.max(RESIZE_MIN_H, Math.round(width / locked));
  const rect = clampRect({ x: placeX(width), y: placeY(height), width, height }, layout);
  return { rect, scale: rect.width / original.width };
}

/** 按住 Shift 缩放角点时锁定原始宽高比，对侧角固定不动。 */
export function aspectRect(original: LayoutRect, dx: number, dy: number, layout: CanvasLayout, handle: ResizeHandle): LayoutRect {
  const corner = (handle === 'nw' || handle === 'ne' || handle === 'sw' || handle === 'se');
  if (!corner) return newRect(original, dx, dy, layout, handle);
  const base = newRect(original, dx, dy, layout, handle);
  const ratio = original.width / original.height;
  const widthDriven = Math.abs(base.width - original.width) / original.width
    >= Math.abs(base.height - original.height) / original.height;
  let width = widthDriven ? base.width : Math.round(base.height * ratio);
  let height = widthDriven ? Math.round(base.width / ratio) : base.height;
  const west = handle.includes('w');
  const north = handle.includes('n');
  const right = original.x + original.width;
  const bottom = original.y + original.height;
  let x = west ? right - width : original.x;
  let y = north ? bottom - height : original.y;
  // 超出画布时整体等比缩回，避免一边贴边把比例压坏。
  const overflowX = x < 0 ? -x : x + width > layout.width ? x + width - layout.width : 0;
  const overflowY = y < 0 ? -y : y + height > layout.height ? y + height - layout.height : 0;
  if (overflowX > 0 || overflowY > 0) {
    const maxWidth = layout.width - (west ? 0 : original.x);
    const maxHeight = layout.height - (north ? 0 : original.y);
    const shrink = Math.min(width / Math.max(1, maxWidth), height / Math.max(1, maxHeight), 1);
    width = Math.max(RESIZE_MIN_W, Math.round(width * shrink));
    height = Math.max(RESIZE_MIN_H, Math.round(width / ratio));
    x = west ? Math.min(layout.width, right) - width : original.x;
    y = north ? Math.min(layout.height, bottom) - height : original.y;
  }
  return clampRect({ x, y, width: Math.max(RESIZE_MIN_W, width), height: Math.max(RESIZE_MIN_H, height) }, layout);
}
