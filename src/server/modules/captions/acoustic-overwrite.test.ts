import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcousticOverwriter, commonPrefixLength } from './acoustic-overwrite.ts';

function clocked() {
  let now = 0;
  return {
    clock: () => now,
    advance(ms: number) { now += ms; },
  };
}

test('首次 partial 直接成稿并标记为 initial', () => {
  const writer = new AcousticOverwriter({ clock: () => 0 });
  const decision = writer.feed({ text: '明天上午', audioEndMs: 400 });
  assert.equal(decision.emit, true);
  assert.equal(decision.reason, 'initial');
  assert.equal(decision.text, '明天上午');
  assert.equal(decision.stablePrefixLen, 0);
});

test('音频时间戳回退的 partial 被丢弃，灰字不会先前进再倒退', () => {
  const writer = new AcousticOverwriter({ clock: () => 0 });
  writer.feed({ text: '明天上午', audioEndMs: 800 });
  const stale = writer.feed({ text: '明天上午十点', audioEndMs: 600 });
  assert.equal(stale.emit, false);
  assert.equal(stale.reason, 'stale');
  assert.equal(writer.text, '明天上午');
});

test('尾部窗口内的一字修正被接受，稳定前缀停在不一致处', () => {
  const { clock, advance } = clocked();
  const writer = new AcousticOverwriter({ clock });
  writer.feed({ text: '明天上午十点在黄蒲区第一会议室开复盘会', audioEndMs: 1_000 });
  advance(300);
  const fixed = writer.feed({ text: '明天上午十点在黄浦区第一会议室开复盘会', audioEndMs: 1_200 });
  assert.equal(fixed.emit, true);
  assert.equal(fixed.text, '明天上午十点在黄浦区第一会议室开复盘会');
  // 冲掉尾部 12 字覆写窗口后，前面 7 字锁为稳定前缀；「蒲/浦」仍可被覆写。
  assert.equal(fixed.stablePrefixLen, 7);
});

test('文本短于覆写窗口时整句都可覆写，不锁死任何前缀', () => {
  const { clock, advance } = clocked();
  const writer = new AcousticOverwriter({ clock });
  writer.feed({ text: '明天在黄蒲区', audioEndMs: 1_000 });
  advance(300);
  const fixed = writer.feed({ text: '明天在黄浦区', audioEndMs: 1_200 });
  assert.equal(fixed.text, '明天在黄浦区');
  assert.equal(fixed.stablePrefixLen, 0);
});

test('厂商声明的稳定前缀不得超过两版真实公共前缀', () => {
  const { clock } = clocked();
  const writer = new AcousticOverwriter({ clock });
  writer.feed({ text: '你好世界', audioEndMs: 1_000, stablePrefixLen: 4 });
  const decision = writer.feed({ text: '你好宇宙', audioEndMs: 1_100, stablePrefixLen: 4 });
  // 若盲信厂商的 4 字，会锁住「世界」而形成自相矛盾的文本。
  assert.equal(decision.text, '你好宇宙');
  assert.equal(decision.reason, 'overwritten');
});

test('改动越过覆写窗口时标记 wide_rewrite，供抖动率统计', () => {
  const { clock, advance } = clocked();
  const writer = new AcousticOverwriter({ overwriteChars: 2, clock });
  writer.feed({ text: '一二三四五六', audioEndMs: 1_000 });
  advance(300);
  const decision = writer.feed({ text: '一二九八七六', audioEndMs: 1_200 });
  assert.equal(decision.reason, 'wide_rewrite');
  assert.equal(decision.text, '一二九八七六');
});

test('新字不足且未到 flush 间隔时不推送，但草稿已推进', () => {
  const { clock, advance } = clocked();
  const writer = new AcousticOverwriter({ minNewChars: 2, flushMs: 180, clock });
  writer.feed({ text: '你好世界', audioEndMs: 1_000 });
  const suppressed = writer.feed({ text: '你好世界啊', audioEndMs: 1_100 });
  assert.equal(suppressed.emit, false);
  assert.equal(suppressed.text, '你好世界啊');
  assert.equal(writer.text, '你好世界啊');

  advance(200);
  const emitted = writer.feed({ text: '你好世界啊们', audioEndMs: 1_300 });
  assert.equal(emitted.emit, true);
});

test('文本未变化时不产生重复推送', () => {
  const writer = new AcousticOverwriter({ clock: () => 0 });
  writer.feed({ text: '你好世界', audioEndMs: 1_000 });
  const duplicate = writer.feed({ text: '你好世界', audioEndMs: 1_100 });
  assert.equal(duplicate.emit, false);
  assert.equal(duplicate.reason, 'duplicate');
});

test('commonPrefixLength 按码元逐字比对', () => {
  assert.equal(commonPrefixLength('明天上午', '明天下午'), 2);
  assert.equal(commonPrefixLength('', '明天'), 0);
  assert.equal(commonPrefixLength('明天', '明天'), 2);
});
