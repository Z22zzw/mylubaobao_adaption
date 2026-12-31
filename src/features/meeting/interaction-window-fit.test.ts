import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateWindowRows, type WindowGroupMeasure } from './interaction-window-fit.ts';

// 实测尺寸（1440×900 讲台画布，互动节点 586×628）：标题 32、组内距 10、行距 10、组间距 18。
const metrics = (overrides: Partial<Record<'questions' | 'bot' | 'reflections', Partial<WindowGroupMeasure>>> = {}) => {
  const base: WindowGroupMeasure[] = [
    { key: 'questions', total: 1, headH: 32, innerGap: 10, listGap: 10, heights: [88] },
    // 鲁宝宝窗口最多取 2 条展示，但 total 是该组全部条数
    { key: 'bot', total: 5, headH: 32, innerGap: 10, listGap: 10, heights: [134, 134] },
    // 最新心得：两条，第一条较长 134、第二条 88
    { key: 'reflections', total: 2, headH: 32, innerGap: 10, listGap: 10, heights: [134, 88] },
  ];
  return base.map(group => ({ ...group, ...overrides[group.key] }));
};

test('互动窗口：鲁宝宝长文不再把最新心得挤成 0 行，三组至少各露一条', () => {
  const result = allocateWindowRows(metrics(), 626, 18);
  assert.deepEqual(result.skipped, [], '三组有内容时都应保底显示');
  assert.equal(result.counts.questions, 1);
  assert.equal(result.counts.bot, 1, '鲁宝宝先露 1 条（共 5 条，标题提示另有 4 条）');
  assert.equal(result.counts.reflections, 2, '剩余空间给最新心得，两条都在');
});

test('互动窗口：空间只够保底时，每组仍各显示首条而不是只剩高频问题与鲁宝宝', () => {
  const result = allocateWindowRows(metrics(), 518, 18);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.counts, { questions: 1, bot: 1, reflections: 1 });
});

test('互动窗口：空间极小时按优先级保留能装下的组，装不下的组进入 skipped 供底部汇总', () => {
  const result = allocateWindowRows(metrics(), 300, 18);
  assert.equal(result.counts.questions, 1);
  assert.deepEqual(result.skipped, ['bot', 'reflections']);
  // 剩余空间按优先级追加：先给高频问题，不会越过它优先给心得。
  const roomy = allocateWindowRows(metrics({
    questions: { total: 3, heights: [88, 88, 88] },
    bot: { total: 1, heights: [134] },
  }), 640, 18);
  assert.equal(roomy.counts.questions, 2, '保底 1 条后剩余空间先追加高频问题第 2 条');
  assert.equal(roomy.counts.bot, 1);
  assert.equal(roomy.counts.reflections, 1, '保底仍有心得首条');
});

test('互动窗口：空分组不占位，null 高度不会被当成可装入', () => {
  const result = allocateWindowRows([
    { key: 'questions', total: 0, headH: 0, innerGap: 0, listGap: 0, heights: [] },
    { key: 'reflections', total: 1, headH: 32, innerGap: 10, listGap: 10, heights: [88] },
  ], 200, 18);
  assert.deepEqual(result.counts, { questions: 0, bot: 0, reflections: 1 });
  assert.deepEqual(result.skipped, []);
  const none = allocateWindowRows(metrics(), 0, 18);
  assert.deepEqual(none.counts, { questions: 0, bot: 0, reflections: 0 });
  assert.deepEqual(none.skipped, ['questions', 'bot', 'reflections']);
});
