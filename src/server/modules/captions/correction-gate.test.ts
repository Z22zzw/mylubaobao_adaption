import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateCorrection } from './correction-gate.ts';
import type { CorrectionEdit } from './lexicon-correction.ts';

test('一字同音修正放行', () => {
  const result = gateCorrection('明天上午十点在黄蒲区开会', '明天上午十点在黄浦区开会');
  assert.equal(result.accepted, true);
});

test('文本没变时不算纠错', () => {
  const result = gateCorrection('明天开会', '明天开会');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'no_change');
});

test('清空文本被拒', () => {
  assert.equal(gateCorrection('明天开会', '   ').reason, 'empty_correction');
});

test('把一句扩写成两句被拒', () => {
  // 原文 8 字，候选远超 1.5 倍，属于重写而非纠错。
  const result = gateCorrection('明天上午开会', '明天上午开会，请大家准时到场，不要迟到。');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'too_long');
});

test('改动量超过三成被拒：这是重写不是纠错', () => {
  const result = gateCorrection('明天上午十点开会', '今天下午三点讨论');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'edit_ratio_exceeded');
});

test('中文数字互换不在闸门保护范围，属于 L3 确认职责', () => {
  // 闸门只保护阿拉伯数字。「一万」与「一千」这类中文数字歧义必须走主动确认，
  // 不是闸门的职责；这里明确它会被放行，避免误以为有保护。
  const result = gateCorrection('预算一万两千元整', '预算一万一千元整');
  assert.equal(result.accepted, true);
});

test('阿拉伯数字被改写时拒绝落地', () => {
  const result = gateCorrection('预算 12000 元', '预算 1200 元');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'protected_entity');
});

test('保护词（人名）被替换时拒绝落地', () => {
  const result = gateCorrection('张三说明天开会', '张四说明天开会', [], { protectedTerms: ['张三'] });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'protected_entity');
});

test('保护词没出现时不构成拒绝理由', () => {
  const result = gateCorrection('李四说明天开会', '李四说明天开会吧', [], { protectedTerms: ['张三'] });
  assert.equal(result.accepted, true);
});

test('edits 与候选文本自洽时放行', () => {
  const edits: CorrectionEdit[] = [{ start: 3, end: 4, from: '副', to: '复', reason: '同音', confidence: 0.9 }];
  const result = gateCorrection('明天开副盘会', '明天开复盘会', edits);
  assert.equal(result.accepted, true);
});

test('edits 说改了但文本没跟上时拒绝', () => {
  // 声称把「明」改成「复」，但候选文本开头仍是「明」：模型给了半真半假的 edits。
  const edits: CorrectionEdit[] = [{ start: 0, end: 1, from: '明', to: '复', reason: '同音', confidence: 0.9 }];
  const result = gateCorrection('明天开副盘会', '明天开复盘会', edits);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'inconsistent_edits');
});

test('阈值可放宽：用于实体已人工确认后的二次纠错', () => {
  // 默认 0.3 会因改动过大被拒；放宽后同一组文本可落地。
  assert.equal(gateCorrection('明天上午十点开会', '后天下午三点开会').reason, 'edit_ratio_exceeded');
  assert.equal(gateCorrection('明天上午十点开会', '后天下午三点开会', [], { maxEditRatio: 0.8 }).accepted, true);
});

// 真实逐字稿平均 45 字、P90 达 100 字，比例阈值在长句上会失去约束力。
const longSource = Array.from({ length: 60 }, (_, index) => String.fromCharCode(0x4e00 + index * 3)).join('');
const rewrite = (count: number) => {
  const chars = Array.from(longSource);
  for (let index = 0; index < count; index += 1) chars[index] = String.fromCharCode(0x9000 + index * 3);
  return chars.join('');
};

test('长句受绝对改动上限约束，即使比例没超', () => {
  // 60 字改 8 字，比例仅 13%，旧逻辑会放行——那已经是润色而非纠错。
  assert.equal(gateCorrection(longSource, rewrite(8)).reason, 'edit_ratio_exceeded');
});

test('长句内的少量真错字仍可纠正', () => {
  assert.equal(gateCorrection(longSource, rewrite(5)).accepted, true);
});

test('绝对上限可按场景放宽', () => {
  assert.equal(gateCorrection(longSource, rewrite(8), [], { maxAbsoluteEdits: 10 }).accepted, true);
});

test('短句不受绝对上限影响，由比例收紧', () => {
  // 8 字句允许上限为 floor(8*0.3)=2：改 3 字被拒，改 1 字通过。
  assert.equal(gateCorrection('明天上午十点开会', '后天下午三点开会').accepted, false);
  assert.equal(gateCorrection('明天上午十点开会', '后天上午十点开会').accepted, true);
});
