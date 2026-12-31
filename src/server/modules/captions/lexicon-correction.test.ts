import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyLexiconRules, withinOneEdit } from './lexicon-correction.ts';

test('热词被助词切开时整体吞并助词，不产生「复盘会会」', () => {
  const result = applyLexiconRules('明天上午十点开复盘的会', { hotwords: ['复盘会'] });
  assert.equal(result.text, '明天上午十点开复盘会');
  assert.equal(result.changed, true);
  assert.ok(!result.text.includes('复盘会会'));
  assert.equal(result.edits[0]?.reason, '热词去助词');
});

test('带空格的口播文本不做跨空格猜测，避免造出垃圾替换', () => {
  // 空格是天然分词间隔，不应被当成「差一个字」的位置。
  const result = applyLexiconRules('明天开复盘 的会', { hotwords: ['复盘会'] });
  assert.equal(result.text, '明天开复盘 的会');
  assert.equal(result.changed, false);
});

test('虚词位的近似不替换：复盘之后我们再开会保持原样', () => {
  const result = applyLexiconRules('复盘之后我们再开会', { hotwords: ['复盘会'] });
  assert.equal(result.text, '复盘之后我们再开会');
  assert.equal(result.changed, false);
});

test('热词一字之差被纠正，记录近似编辑', () => {
  const result = applyLexiconRules('明天在黄蒲区开会', { hotwords: ['黄浦区'] });
  assert.equal(result.text, '明天在黄浦区开会');
  assert.equal(result.edits[0]?.reason, '热词近似');
  assert.equal(result.edits[0]?.confidence, 0.92);
});

test('已经命中热词时不重复改写', () => {
  const result = applyLexiconRules('明天在黄浦区开会', { hotwords: ['黄浦区'] });
  assert.equal(result.text, '明天在黄浦区开会');
  assert.equal(result.changed, false);
  assert.equal(result.edits.length, 0);
});

test('显式别名按全量替换并记录高置信编辑', () => {
  const result = applyLexiconRules('把PPT发我，PPT模板也发我', { aliases: { PPT: 'slides' } });
  assert.equal(result.text, '把slides发我，slides模板也发我');
  assert.equal(result.edits.length, 2);
  assert.equal(result.edits[0]?.reason, '显式别名');
});

test('长热词优先，短热词不会先吃掉一半', () => {
  const result = applyLexiconRules('明天开复盘的会', { hotwords: ['复盘', '复盘会'] });
  assert.equal(result.text, '明天开复盘会');
});

test('两字热词不做近似替换，避免高风险猜测', () => {
  // 共享字符数不足一半时直接放过，交由主动确认处理。
  const result = applyLexiconRules('把那个方按发我', { hotwords: ['方案'] });
  assert.equal(result.text, '把那个方按发我');
  assert.equal(result.changed, false);
});

test('空文本与无热词输入是恒等变换', () => {
  assert.deepEqual(applyLexiconRules(''), { text: '', edits: [], changed: false });
  assert.deepEqual(applyLexiconRules('随便一句话'), { text: '随便一句话', edits: [], changed: false });
});

test('withinOneEdit 判定一次编辑内的等长与差一字', () => {
  assert.equal(withinOneEdit('黄浦区', '黄蒲区'), true);
  assert.equal(withinOneEdit('黄浦区', '黄浦'), true);
  assert.equal(withinOneEdit('黄浦区', '黄浦区区'), true);
  assert.equal(withinOneEdit('黄浦区', '黄浦江边'), false);
});
