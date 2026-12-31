import assert from 'node:assert/strict';
import test from 'node:test';
import { fixedPrefixLength, type CaptionWord } from './native-caption-adapter.ts';

function word(text: string, fixed: boolean, punctuation = ''): CaptionWord {
  return { text, fixed, punctuation, beginMs: 0, endMs: 0, speakerId: null };
}

test('无词级明细或空数组时返回 0，表示「厂商未声明」', () => {
  assert.equal(fixedPrefixLength(undefined), 0);
  assert.equal(fixedPrefixLength([]), 0);
});

test('只统计从头开始连续 fixed 的部分', () => {
  const words = [word('明天', true), word('上午', true), word('十点', false), word('开会', true)];
  // 「明天上午」= 4 字；第三个词未锁定，后面即使又出现 fixed 也不能算进前缀。
  assert.equal(fixedPrefixLength(words), 4);
});

test('首个词就未锁定时前缀为 0，不能凭空锁定', () => {
  assert.equal(fixedPrefixLength([word('明天', false), word('上午', true)]), 0);
});

test('标点计入前缀长度，与拼回正文的口径一致', () => {
  const words = [word('明天', true, '，'), word('上午', true, '。'), word('十点', false)];
  // 「明天，」3 字 + 「上午。」3 字 = 6。
  assert.equal(fixedPrefixLength(words), 6);
});

test('全部锁定时前缀等于全部正文长度', () => {
  const words = [word('复盘', true), word('会', true, '。')];
  assert.equal(fixedPrefixLength(words), '复盘会。'.length);
});
