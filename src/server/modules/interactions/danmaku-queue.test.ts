import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDanmakuQueue } from './danmaku-queue.ts';

const meeting = 'meeting';
const speeds = { display: 'normal', mobile: 'fast' } as const;
const fast = { display: 'fast', mobile: 'fast' } as const;

function start() {
  let time = 0;
  const queue = createDanmakuQueue(() => time);
  queue.transition(meeting, 'running');
  return { queue, advanceTo: (next: number) => { time = next; } };
}

test('both surfaces play the same accepted order and pause at their own positions', () => {
  const { queue, advanceTo } = start();
  const first = queue.submit(meeting, 'a', 'first', '第一条弹幕', speeds);
  const second = queue.submit(meeting, 'b', 'second', '第二条弹幕', speeds);
  assert.deepEqual(first, { sequence: 1, text: '第一条弹幕' });
  assert.equal(second.sequence, 2);
  advanceTo(8_000);
  assert.deepEqual(queue.read(meeting, 'mobile', speeds), { message: second, durationMs: 8_000, elapsedMs: 0, paused: false });
  assert.deepEqual(queue.read(meeting, 'display', speeds), { message: first, durationMs: 14_000, elapsedMs: 8_000, paused: false });

  advanceTo(10_000);
  queue.transition(meeting, 'paused');
  advanceTo(50_000);
  assert.deepEqual(queue.read(meeting, 'mobile', speeds), { message: second, durationMs: 8_000, elapsedMs: 2_000, paused: true });
  assert.deepEqual(queue.read(meeting, 'display', speeds), { message: first, durationMs: 14_000, elapsedMs: 10_000, paused: true });
  // 课间休息不接收新弹幕：播放位置继续冻结，发送与幂等重试都返回 409 课间提示。
  assert.throws(() => queue.submit(meeting, 'a', 'first', first.text, speeds),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.throws(() => queue.submit(meeting, 'b', 'third', '暂停时发出', speeds),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.deepEqual(queue.read(meeting, 'mobile', speeds), { message: second, durationMs: 8_000, elapsedMs: 2_000, paused: true });

  queue.transition(meeting, 'running');
  advanceTo(54_000);
  assert.deepEqual(queue.read(meeting, 'display', speeds), { message: second, durationMs: 14_000, elapsedMs: 0, paused: false });
  assert.deepEqual(queue.read(meeting, 'mobile', speeds), { message: second, durationMs: 8_000, elapsedMs: 6_000, paused: false });
  // 恢复上课后可继续发送，按序排在已有弹幕之后。
  const afterResume = queue.submit(meeting, 'a', 'after-resume', '恢复后发出', speeds);
  assert.equal(afterResume.sequence, 3);
  advanceTo(56_000);
  assert.deepEqual(queue.read(meeting, 'mobile', speeds), { message: afterResume, durationMs: 8_000, elapsedMs: 0, paused: false });
  advanceTo(68_000);
  assert.deepEqual(queue.read(meeting, 'display', speeds), { message: afterResume, durationMs: 14_000, elapsedMs: 0, paused: false });
  advanceTo(82_000);
  assert.equal(queue.read(meeting, 'display', speeds), null);
});

test('changing speed preserves fractional progress on the affected surface', () => {
  const { queue, advanceTo } = start();
  const message = queue.submit(meeting, 'a', 'first', '变更速度', fast);
  advanceTo(4_000);
  const edited = { display: 'slow', mobile: 'fast' } as const;
  assert.deepEqual(queue.read(meeting, 'display', edited), { message, durationMs: 22_000, elapsedMs: 11_000, paused: false });
  assert.deepEqual(queue.read(meeting, 'mobile', edited), { message, durationMs: 8_000, elapsedMs: 4_000, paused: false });
  advanceTo(14_999);
  assert.equal(queue.read(meeting, 'display', edited)?.elapsedMs, 21_999);
  advanceTo(15_000);
  assert.equal(queue.read(meeting, 'display', edited), null);
});

test('text, retries, rate limits, and each surface capacity are enforced at acceptance', () => {
  const { queue, advanceTo } = start();
  const slow = { display: 'slow', mobile: 'fast' } as const;
  const emoji = '🙂'.repeat(80);
  for (const invalid of ['  ', emoji + '🙂', '第一行\n第二行', '控制\0字符', '\ud800']) {
    assert.throws(() => queue.submit(meeting, 'a', 'initial', invalid, slow), { statusCode: 400, code: 'DANMAKU_INVALID_TEXT' });
  }
  const first = queue.submit(meeting, 'a', 'initial', emoji, slow);
  assert.equal(first.text, emoji);
  const literal = '<img src=x onerror=alert(1)>';
  assert.equal(queue.submit(meeting, 'b', 'initial', literal, slow).text, literal);
  assert.deepEqual(queue.submit(meeting, 'a', 'initial', emoji, slow), first);
  assert.throws(() => queue.submit(meeting, 'a', 'initial', '不同文字', slow), { statusCode: 409, code: 'DANMAKU_CONFLICT' });
  advanceTo(2_999);
  assert.throws(() => queue.submit(meeting, 'a', 'second', '限流', slow), { statusCode: 429, code: 'DANMAKU_RATE_LIMIT' });
  advanceTo(3_000);
  assert.equal(queue.submit(meeting, 'a', 'second', '限流重试', slow).sequence, 3);
  for (let index = 4; index <= 50; index++) {
    assert.equal(queue.submit(meeting, `participant-${index}`, 'first', `弹幕${index}`, slow).sequence, index);
  }
  advanceTo(8_000);
  assert.equal(queue.read(meeting, 'mobile', slow)?.message.sequence, 2);
  assert.equal(queue.read(meeting, 'display', slow)?.message.sequence, 1);
  assert.throws(() => queue.submit(meeting, 'c', 'first', '等空位', slow), { statusCode: 429, code: 'DANMAKU_QUEUE_FULL' });
  assert.deepEqual(queue.submit(meeting, 'a', 'initial', emoji, slow), first);
  advanceTo(22_000);
  assert.equal(queue.submit(meeting, 'c', 'first', '等空位', slow).sequence, 51);
});

test('receipts remain available for the full meeting and are cleared after it ends', () => {
  const { queue, advanceTo } = start();
  const first = queue.submit(meeting, 'a', '0', '第一个', fast);
  for (let index = 1; index < 10_000; index++) {
    advanceTo(index * 8_000);
    assert.equal(queue.submit(meeting, 'a', String(index), '后续', fast).sequence, index + 1);
  }
  advanceTo(10_000 * 8_000);
  assert.throws(() => queue.submit(meeting, 'a', '10000', '超过场次上限', fast), { statusCode: 409, code: 'DANMAKU_LIMIT' });
  assert.deepEqual(queue.submit(meeting, 'a', '0', first.text, fast), first);
  assert.equal(queue.read(meeting, 'display', fast), null);
  assert.equal(queue.read('next', 'display', fast), null);
  queue.transition(meeting, 'ended');
  assert.throws(() => queue.submit(meeting, 'a', '0', first.text, fast), { statusCode: 410, code: 'INTERACTION_ENDED' });
  queue.transition('next', 'running');
  assert.deepEqual(queue.submit('next', 'a', '0', '新场', fast), { sequence: 1, text: '新场' });
  assert.equal(queue.read(meeting, 'display', fast), null);
});
