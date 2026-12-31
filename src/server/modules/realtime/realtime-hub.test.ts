import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRealtimeHub } from './realtime-hub.ts';

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

test('握手返回当前序号，无变化挂起至超时返回空变化', async () => {
  const hub = createRealtimeHub();
  hub.touch('m1', 'session');
  const handshake = await hub.wait('m1', ['session'], -1, 50, new AbortController().signal);
  assert.deepEqual(handshake, { seq: 1, changed: [] });
  const started = Date.now();
  const result = await hub.wait('m1', ['session'], 1, 40, new AbortController().signal);
  assert.deepEqual(result, { seq: 1, changed: [] });
  assert.ok(Date.now() - started >= 30, '无变化时应挂起到超时');
});

test('订阅主题变化时立即唤醒并只报告变化的主题', async () => {
  const hub = createRealtimeHub();
  const controller = new AbortController();
  const pending = hub.wait('m1', ['session', 'captions'], 0, 5_000, controller.signal);
  await tick();
  assert.equal(hub.hasSubscribers(), true);
  assert.deepEqual([...hub.wanted('m1')].sort(), ['captions', 'session']);
  const started = Date.now();
  hub.touch('m1', 'captions');
  const result = await pending;
  assert.ok(Date.now() - started < 100, '有变化应立即返回');
  assert.equal(result?.seq, 1);
  assert.deepEqual(result?.changed, ['captions']);
});

test('不相关主题不唤醒等待者', async () => {
  const hub = createRealtimeHub();
  const controller = new AbortController();
  const pending = hub.wait('m1', ['session'], 0, 5_000, controller.signal);
  await tick();
  hub.touch('m1', 'captions');
  await tick(30);
  assert.equal(hub.hasSubscribers(), true, '不相关主题不应结算等待');
  hub.touch('m1', 'session');
  const result = await pending;
  assert.deepEqual(result?.changed, ['session']);
  assert.equal(result?.seq, 2);
});

test('落后于服务端序号时返回 reset，避免丢状态', async () => {
  const hub = createRealtimeHub();
  hub.touch('m1', 'session');
  const result = await hub.wait('m1', ['session'], 99, 50, new AbortController().signal);
  assert.deepEqual(result, { seq: 1, changed: [], reset: true });
});

test('客户端断开取消等待并从订阅集合移除', async () => {
  const hub = createRealtimeHub();
  const controller = new AbortController();
  const pending = hub.wait('m1', ['session'], 0, 5_000, controller.signal);
  await tick();
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(hub.hasSubscribers(), false);
  assert.deepEqual(hub.activeMeetings(), []);
});

test('touch 在无订阅者时不保留等待者，遗忘会议会唤醒并重置', async () => {
  const hub = createRealtimeHub();
  const controller = new AbortController();
  const pending = hub.wait('m1', ['session'], 0, 5_000, controller.signal);
  await tick();
  hub.forget('m1');
  const result = await pending;
  assert.equal(result?.reset, true);
  assert.equal(hub.hasSubscribers(), false);
  hub.touch('m1', 'session');
  assert.equal(hub.seq('m1'), 1);
});

test('关停时所有挂起等待立即返回 null', async () => {
  const hub = createRealtimeHub();
  const a = hub.wait('m1', ['session'], 0, 5_000, new AbortController().signal);
  const b = hub.wait('m2', ['captions'], 0, 5_000, new AbortController().signal);
  await tick();
  hub.shutdown();
  assert.equal(await a, null);
  assert.equal(await b, null);
});
