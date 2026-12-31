import assert from 'node:assert/strict';
import test from 'node:test';
import { aspectRect, canvasSafeMargin, newRect, proportionalRect, RESIZE_MIN_W, RESIZE_MIN_H, snapMoveRect, snapResizeRect } from './resize-rect.ts';
import type { CanvasLayout, LayoutRect } from '../../contracts/layout.ts';

const board: CanvasLayout = {
  width: 1920, height: 1080, sizeMode: 'preset',
  background: { color: '#fff', assetId: null },
  nodes: [], courseQueue: [], activeCourseId: null,
  decorations: { frames: true, radius: 16, dividers: { enabled: true, color: '#ccc', width: 1, style: 'solid' } },
  template: null, scheme: 'custom',
};

const base: LayoutRect = { x: 200, y: 150, width: 400, height: 300 };
const right = base.x + base.width;   // 600
const bottom = base.y + base.height; // 450

test('无锚点拖动只平移，尺寸不变', () => {
  const r = newRect(base, 30, -20, board);
  assert.deepEqual(r, { x: 230, y: 130, width: 400, height: 300 });
});

test('中点 e/w 只改宽度，高度与对侧边缘固定', () => {
  const e = newRect(base, 50, 999, board, 'e');
  assert.equal(e.x, base.x, 'e 锚点 x 不变');
  assert.equal(e.width, base.width + 50);
  assert.equal(e.height, base.height, 'e 锚点不改高度');
  assert.equal(e.y, base.y);

  const w = newRect(base, 50, -999, board, 'w');
  assert.equal(w.x, base.x + 50, 'w 锚点右边缘固定在 600');
  assert.equal(w.x + w.width, right, '对侧右边绝对不动');
  assert.equal(w.height, base.height, 'w 锚点不改高度');
});

test('中点 n/s 只改高度，宽度与对侧边缘固定', () => {
  const s = newRect(base, 999, 60, board, 's');
  assert.equal(s.y, base.y, 's 锚点 y 不变');
  assert.equal(s.height, base.height + 60);
  assert.equal(s.width, base.width, 's 锚点不改宽度');

  const n = newRect(base, -999, 40, board, 'n');
  assert.equal(n.y + n.height, bottom, 'n 锚点下边缘固定在 450');
  assert.equal(n.width, base.width, 'n 锚点不改宽度');
  assert.equal(n.x, base.x);
});

test('四角同时改宽高，且被拖动的对侧边缘固定', () => {
  const se = newRect(base, 40, 30, board, 'se');
  assert.equal(se.x, base.x, 'se 左上固定');
  assert.equal(se.y, base.y);
  assert.equal(se.width, base.width + 40);
  assert.equal(se.height, base.height + 30);

  const nw = newRect(base, 30, 20, board, 'nw');
  assert.equal(nw.x + nw.width, right, 'nw 右下固定');
  assert.equal(nw.y + nw.height, bottom);
  assert.equal(nw.width, base.width - 30);
  assert.equal(nw.height, base.height - 20);

  const ne = newRect(base, -50, 25, board, 'ne');
  assert.equal(ne.y + ne.height, bottom, 'ne 下边缘固定');
  assert.equal(ne.x, base.x, 'ne 左边固定');
  assert.equal(ne.width, base.width - 50);

  const sw = newRect(base, 35, -40, board, 'sw');
  assert.equal(sw.x + sw.width, right, 'sw 右边缘固定');
  assert.equal(sw.y, base.y, 'sw 上边缘固定');
});

test('最小尺寸钳制：左/上锚点不会越界把模块缩没', () => {
  const w = newRect(base, 9999, 0, board, 'w');
  assert.equal(w.x, right - RESIZE_MIN_W);
  assert.equal(w.width, RESIZE_MIN_W);

  const n = newRect(base, 0, 9999, board, 'n');
  assert.equal(n.y, bottom - RESIZE_MIN_H);
  assert.equal(n.height, RESIZE_MIN_H);

  const e = newRect(base, -9999, 0, board, 'e');
  assert.equal(e.width, RESIZE_MIN_W);
});

test('画布边界钳制：向画布外拖动不会越界', () => {
  const se = newRect(base, 9999, 9999, board, 'se');
  assert.equal(se.x + se.width, board.width);
  assert.equal(se.y + se.height, board.height);

  const nw = newRect(base, -9999, -9999, board, 'nw');
  assert.equal(nw.x, 0);
  assert.equal(nw.y, 0);
});


const peers = [
  { id: 'course', rect: { x: 100, y: 100, width: 800, height: 500 } },
  { id: 'clock', rect: { x: 1000, y: 90, width: 300, height: 160 } },
];

test('拖动吸附到其他模块边缘并给出参考线', () => {
  // 把 base 往右上拖，左边缘接近 100（课件左边缘），上边缘接近 100。
  const moved = snapMoveRect(base, -97, -46, board, peers, 'title', 8);
  assert.equal(moved.rect.x, 100);
  assert.equal(moved.rect.y, 100);
  assert.deepEqual(moved.guides, [{ axis: 'x', at: 100 }, { axis: 'y', at: 100 }]);
});

test('拖动吸附到四边安全外边距，避免贴边破坏版式', () => {
  const moved = snapMoveRect(base, -180, -120, board, [], 'title', 8);
  assert.equal(moved.rect.x, canvasSafeMargin);
  assert.equal(moved.rect.y, canvasSafeMargin);
  assert.deepEqual(moved.guides, [{ axis: 'x', at: canvasSafeMargin }, { axis: 'y', at: canvasSafeMargin }]);
});

test('拖动没有命中参考线时保持自由位置', () => {
  const moved = snapMoveRect(base, 23, 63, board, peers, 'title', 8);
  assert.deepEqual(moved.rect, { x: 223, y: 213, width: 400, height: 300 });
  assert.deepEqual(moved.guides, []);
});

test('缩放吸附只移动被拖动的边，对侧边缘保持不动', () => {
  // e 边从 600 拖到 996，距 clock 右边缘 1300 远；靠近 course 右边缘 900 → 吸附到 900。
  const resized = snapResizeRect(base, 297, 0, board, peers, 'title', 'e', 8);
  assert.equal(resized.rect.x, 200);
  assert.equal(resized.rect.x + resized.rect.width, 900);
  assert.deepEqual(resized.guides, [{ axis: 'x', at: 900 }]);
});

test('角点缩放按住 Shift 时锁定宽高比', () => {
  // 原始 4:3，向右下拖成 4:3 的等比尺寸。
  const locked = aspectRect(base, 200, 10, board, 'se');
  assert.equal(locked.width, 600);
  assert.equal(locked.height, 450);
  assert.equal(locked.x, 200);
  assert.equal(locked.y, 150);
  // 左上角拖动时右边缘 / 下边缘保持不动。
  const nw = aspectRect(base, -200, -10, board, 'nw');
  assert.equal(nw.x + nw.width, right);
  assert.equal(nw.y + nw.height, bottom);
});

test('proportionalRect 角点锁定比例并锚定对侧角', () => {
  const se = proportionalRect(base, 200, 10, board, 'se');
  assert.deepEqual(se.rect, { x: 200, y: 150, width: 600, height: 450 });
  assert.equal(se.scale, 1.5);

  const nw = proportionalRect(base, -200, -10, board, 'nw');
  assert.equal(nw.rect.x + nw.rect.width, right, 'nw 右下角固定');
  assert.equal(nw.rect.y + nw.rect.height, bottom);
  assert.equal(nw.rect.width, 600);
  assert.equal(nw.rect.height, 450);

  // 缩小同样保持比例
  const small = proportionalRect(base, -200, -150, board, 'se');
  assert.equal(small.rect.width, 200);
  assert.equal(small.rect.height, 150);
});

test('proportionalRect 边中点只做主方向缩放，对侧边锚定、垂直方向保持中心', () => {
  const e = proportionalRect(base, 100, 999, board, 'e');
  assert.equal(e.rect.x, base.x, 'e 左边固定');
  assert.equal(e.rect.width, 500);
  assert.equal(e.rect.height, 375);
  assert.ok(Math.abs(e.rect.y + e.rect.height / 2 - (base.y + base.height / 2)) <= 0.5, '垂直中心基本不变');

  const s = proportionalRect(base, 999, 60, board, 's');
  assert.equal(s.rect.y, base.y, 's 上边固定');
  assert.equal(s.rect.height, 360);
  assert.equal(s.rect.width, 480);
  assert.equal(s.rect.x + s.rect.width / 2, base.x + base.width / 2, '水平中心不变');

  const n = proportionalRect(base, -999, -60, board, 'n');
  assert.equal(n.rect.y + n.rect.height, bottom, 'n 下边固定');
  assert.equal(n.rect.width, 480);
  assert.equal(n.rect.height, 360);
  assert.equal(n.rect.x + n.rect.width / 2, base.x + base.width / 2);
});

test('proportionalRect 按指定比例锁定：课件 16:9、二维码 1:1，边拖也不变形', () => {
  const course: LayoutRect = { x: 100, y: 100, width: 800, height: 450 };
  const grown = proportionalRect(course, 0, 90, board, 's', { ratio: 16 / 9 });
  assert.equal(grown.rect.height, 540);
  assert.equal(grown.rect.width, 960);
  assert.ok(Math.abs(grown.rect.width / grown.rect.height - 16 / 9) < 0.002);
  assert.equal(grown.rect.x + grown.rect.width / 2, course.x + course.width / 2);

  const qr: LayoutRect = { x: 1600, y: 40, width: 71, height: 72 };
  const squared = proportionalRect(qr, 30, 0, board, 'e', { ratio: 1 });
  assert.equal(squared.rect.width, squared.rect.height, '二维码恒为正方形');
  assert.equal(squared.rect.width, 101);
  assert.equal(squared.rect.x, qr.x);
});

test('proportionalRect 不越出画布、不小于最小尺寸', () => {
  const big = proportionalRect(base, 9999, 9999, board, 'se');
  assert.ok(big.rect.x + big.rect.width <= board.width);
  assert.ok(big.rect.y + big.rect.height <= board.height);
  assert.ok(Math.abs(big.rect.width / big.rect.height - 4 / 3) < 0.005);

  const tiny = proportionalRect(base, -9999, -9999, board, 'se');
  assert.ok(tiny.rect.width >= RESIZE_MIN_W);
  assert.ok(tiny.rect.height >= RESIZE_MIN_H);
  assert.equal(tiny.rect.x, base.x);
  assert.equal(tiny.rect.y, base.y);
});

test('proportionalRect 服从 minScale/maxScale（字号约束）', () => {
  const small: LayoutRect = { x: 100, y: 100, width: 100, height: 75 };
  const max = proportionalRect(small, 5000, 5000, board, 'se', { minScale: 12 / 34, maxScale: 160 / 34 });
  assert.ok(Math.abs(max.scale - 160 / 34) < 0.01);
  assert.equal(Math.round(34 * max.scale), 160, '字号不超过上限');
  assert.ok(Math.abs(max.rect.width / max.rect.height - 4 / 3) < 0.01);
  const min = proportionalRect(base, -5000, -5000, board, 'se', { minScale: 12 / 34, maxScale: 160 / 34 });
  assert.ok(Math.abs(min.scale - 12 / 34) < 0.01);
  assert.equal(Math.round(34 * min.scale), 12, '字号不低于下限');
  assert.ok(Math.abs(min.rect.width / min.rect.height - 4 / 3) < 0.02);
  assert.equal(min.rect.x, base.x);
  assert.equal(min.rect.y, base.y);
});
