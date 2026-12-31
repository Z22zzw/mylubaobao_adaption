import assert from 'node:assert/strict';
import test from 'node:test';
import { dwellMs, latestStartIndex, planScreens, type StreamItem } from './wall-stream.ts';

/** 依 heights 生成流式条目；gap 模拟消息间距，正文首行在 meta 行（20px）之后，行高 24px。 */
const itemsOf = (heights: number[], chars = 20, gap = 10): StreamItem[] => {
  const out: StreamItem[] = [];
  let top = 0;
  heights.forEach(height => {
    out.push({ top, height, chars, bodyTop: top + 20, lineH: 24 });
    top += height + gap;
  });
  return out;
};

test('停留时长：随字数增长，钳制在 1.8s–8s', () => {
  assert.equal(dwellMs(0), 1800);
  assert.equal(dwellMs(20), 3000);
  assert.equal(dwellMs(6), 2160);
  assert.equal(dwellMs(500), 8000);
});

test('多屏规划：每屏只装完整消息，offset 对齐消息顶部，最后一屏覆盖最新消息', () => {
  const items = itemsOf([100, 100, 100, 100, 100, 100]); // 每条 top 间隔 110
  const screens = planScreens(items, 250);
  assert.deepEqual(screens.map(s => s.offset), [0, 220, 440], '每屏 2 条（100+10+100=210 ≤ 250）');
  assert.deepEqual(screens.map(s => [s.from, s.to]), [[0, 1], [2, 3], [4, 5]]);
  assert.equal(latestStartIndex(screens), 2, '最新消息从最后一屏开始');
});

test('全部内容装得下时只有一屏且 offset 为 0', () => {
  const screens = planScreens(itemsOf([60, 80]), 400);
  assert.equal(screens.length, 1);
  assert.equal(screens[0]!.offset, 0);
  assert.equal(screens[0]!.from, 0);
  assert.equal(screens[0]!.to, 1);
  assert.equal(latestStartIndex(screens), 0);
});

test('单条消息高于可视区：按整行分屏，顶部对齐行首，末屏完整覆盖结尾', () => {
  const items = itemsOf([600], 320); // meta 20 + 文本行
  const screens = planScreens(items, 240);
  assert.deepEqual(screens.map(s => s.offset), [0, 236, 452]);
  assert.equal(screens[0]!.offset, 0, '从消息顶部开始');
  for (const screen of screens.slice(1)) {
    assert.equal((screen.offset - items[0]!.bodyTop) % 24, 0, '每段顶部落在正文行首，不切半行');
  }
  const last = screens[screens.length - 1]!;
  assert.ok(last.offset + 240 >= 600, '末屏覆盖消息末尾');
  assert.ok(600 - last.offset <= 240, '末屏剩余内容不超过一屏');
  assert.ok(screens.every(screen => screen.from === 0 && screen.to === 0));
  for (let i = 1; i < screens.length; i += 1) {
    assert.ok(screens[i]!.offset > screens[i - 1]!.offset, '分段 offset 单调递增');
  }
});

test('单条消息只比可视区高一点：拆为两段，第二段从下一行行首开始', () => {
  const screens = planScreens(itemsOf([188], 80), 178); // 20 meta + 7 行
  assert.deepEqual(screens.map(s => s.offset), [0, 164]);
  assert.equal(screens[1]!.offset - 20, 144, '第二段对齐第 7 行行首（6 行 × 24px）');
});

test('长回答前有短消息：最新消息从长回答第一段开始展示', () => {
  const items = itemsOf([60, 60, 600], 40);
  const screens = planScreens(items, 240);
  const first = latestStartIndex(screens);
  assert.equal(screens[first]!.from, 2, '定位到长回答所在条目');
  assert.equal(screens[first]!.offset, items[2]!.top, '从长回答顶部开始，不漏开头');
});

test('空列表或零视口返回空规划', () => {
  assert.deepEqual(planScreens([], 300), []);
  assert.deepEqual(planScreens(itemsOf([100]), 0), []);
});
