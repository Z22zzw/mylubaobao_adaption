import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createApp } from '../../app.ts';

test('举手提问路由：开关校验、身份门槛、排队与放下、控台清空、关闭与课间/结束边界', async (t) => {
  const address = '127.0.0.1';
  let now = 10_000;
  const app = createApp({ databasePath: ':memory:', interactionNow: () => now,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meetingPath = '/api/meetings/' + current.id;
  const interaction = meetingPath + '/interaction';
  const command = async (action: 'start' | 'pause' | 'resume' | 'end' | 'exit') => {
    now += 1_000;
    const response = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
      action, requestId: randomUUID(), expectedRevision: current.revision,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  };
  const raiseSwitch = (body: object) => app.inject({ method: 'PATCH', url: interaction + '/raise', payload: body });

  // 未开启入口时无法开启举手提问；非法载荷返回 400。
  const closed = await raiseSwitch({ entryVersion: randomUUID(), enabled: true });
  assert.equal(closed.statusCode, 410, closed.body);
  assert.equal(closed.json().code, 'INTERACTION_CLOSED');
  assert.equal((await raiseSwitch({ entryVersion: randomUUID(), enabled: 'yes' })).statusCode, 400);
  assert.equal((await raiseSwitch({ enabled: true })).statusCode, 400);
  await command('start');
  const opened = await app.inject({ method: 'POST', url: interaction + '/entry', payload: { address } });
  assert.equal(opened.statusCode, 200, opened.body);
  const snapshot = opened.json();
  assert.equal(snapshot.raiseEnabled, true, '举手内化为默认能力，不再需要先开启开关');
  const { url, qrVersion } = snapshot.entry;
  const joinUrl = new URL(url);
  const display = async () => (await app.inject(interaction + '/display')).json();
  const feed = async () => (await app.inject(interaction + '/feed')).json();
  assert.deepEqual((await display()).raises, []);
  assert.equal((await display()).raiseEnabled, true);
  assert.deepEqual((await feed()).raises, []);
  assert.equal((await feed()).raiseEnabled, true);

  // 兼容旧接口：版本不匹配 409；正确版本可显式调整（新 UI 不再暴露开关）。
  const stale = await raiseSwitch({ entryVersion: randomUUID(), enabled: false });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'INTERACTION_ENTRY_CHANGED');

  const phone = (path: string, token: string, method: 'GET' | 'POST' | 'PUT', body?: object) =>
    fetch(joinUrl.origin + path, {
      method, signal: AbortSignal.timeout(2_000),
      headers: { Connection: 'close', Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const join = async () => {
    const response = await fetch(joinUrl.origin + '/api/participant/join', {
      method: 'POST', signal: AbortSignal.timeout(2_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: joinUrl.hash.slice(1) }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).token as string;
  };
  const one = await join();
  const two = await join();
  const three = await join();
  const putRaise = (token: string, raised: boolean) => phone('/api/participant/raise', token, 'PUT', { raised });
  const state = async (token: string) => (await phone('/api/participant/state', token, 'GET')).json();
  const metrics = async () => (await app.inject(interaction + '/entry')).json().metrics;

  // 非法载荷 400；未确认身份举手 403。
  assert.equal((await putRaise(one, 'yes' as unknown as boolean)).status, 400);
  const anonymous = await putRaise(one, true);
  assert.equal(anonymous.status, 403);
  assert.equal((await anonymous.json()).code, 'INTERACTION_RAISE_IDENTITY');

  const profile = (token: string, name: string) => phone('/api/participant/profile', token, 'PUT', { name, className: '高一（1）班' });
  assert.equal((await profile(one, '张三')).status, 200);
  assert.equal((await profile(two, '李四')).status, 200);
  assert.equal((await profile(three, '王五')).status, 200);

  const firstRaise = await putRaise(one, true);
  assert.equal(firstRaise.status, 200, await firstRaise.clone().text());
  const firstBody = await firstRaise.json();
  assert.equal(firstBody.raised, true);
  assert.equal(firstBody.position, 1);
  assert.equal(firstBody.raises.length, 1);
  assert.equal(firstBody.raises[0].authorName, '张三');
  assert.equal(firstBody.raises[0].mine, true);
  assert.match(firstBody.raises[0].authorAvatar, /^student-[1-8]$/);
  // 重复举手幂等：位置不变。
  const repeat = await (await putRaise(one, true)).json();
  assert.equal(repeat.position, 1);
  assert.equal(repeat.raises.length, 1);
  // 举手不写入互动统计。
  const raiseMetrics = await metrics();
  assert.equal(raiseMetrics.online, 3);
  assert.equal(raiseMetrics.interacting, 0);
  assert.equal(raiseMetrics.submitted, 0);

  now += 500;
  const second = await (await putRaise(two, true)).json();
  assert.equal(second.position, 2);
  assert.deepEqual(second.raises.map((item: { authorName: string; mine: boolean }) => [item.authorName, item.mine]),
    [['张三', false], ['李四', true]]);

  const shown = await display();
  assert.equal(shown.raiseEnabled, true);
  assert.deepEqual(shown.raises.map((item: { authorName: string }) => item.authorName), ['张三', '李四']);
  assert.equal(shown.raises[0].mine, undefined);
  const liveFeed = await feed();
  assert.equal(liveFeed.raiseEnabled, true);
  assert.deepEqual(liveFeed.raises.map((item: { authorName: string }) => item.authorName), ['张三', '李四']);

  const phoneState = await state(two);
  assert.equal(phoneState.live.raiseEnabled, true);
  assert.deepEqual(phoneState.live.raises.map((item: { authorName: string; mine: boolean }) => [item.authorName, item.mine]),
    [['张三', false], ['李四', true]]);

  // 关闭开关：新举手 403，已有排队在服务端保留但画布标记为关闭。
  assert.equal((await raiseSwitch({ entryVersion: qrVersion, enabled: false })).json().raiseEnabled, false);
  const disabled = await putRaise(three, true);
  assert.equal(disabled.status, 403);
  assert.equal((await disabled.json()).code, 'INTERACTION_RAISE_DISABLED');
  const hidden = await display();
  assert.equal(hidden.raiseEnabled, false);
  assert.equal(hidden.raises.length, 2);
  assert.equal((await state(three)).live.raiseEnabled, false);

  assert.equal((await raiseSwitch({ entryVersion: qrVersion, enabled: true })).json().raiseEnabled, true);
  // 放下后重新举手排到队尾。
  const lowered = await (await putRaise(one, false)).json();
  assert.equal(lowered.raised, false);
  assert.equal(lowered.position, null);
  assert.deepEqual(lowered.raises.map((item: { authorName: string }) => item.authorName), ['李四']);
  assert.equal((await state(two)).live.raises[0].mine, true);
  now += 500;
  const requeued = await (await putRaise(one, true)).json();
  assert.equal(requeued.position, 2);
  assert.deepEqual(requeued.raises.map((item: { authorName: string }) => item.authorName), ['李四', '张三']);

  // 课间休息：不能举起或放下，控台仍可清空。
  await command('pause');
  const pausedRaise = await putRaise(one, true);
  assert.equal(pausedRaise.status, 409);
  const pausedBody = await pausedRaise.json();
  assert.equal(pausedBody.code, 'INTERACTION_PAUSED');
  const pausedLower = await putRaise(one, false);
  assert.equal(pausedLower.status, 409);
  const clearedPaused = await app.inject({ method: 'DELETE', url: interaction + '/raises' });
  assert.equal(clearedPaused.statusCode, 200, clearedPaused.body);
  assert.deepEqual(clearedPaused.json(), { cleared: 2 });
  assert.deepEqual((await display()).raises, []);
  await command('resume');
  assert.equal((await putRaise(one, true)).status, 200);
  assert.equal((await putRaise(two, true)).status, 200);
  const cleared = await app.inject({ method: 'DELETE', url: interaction + '/raises' });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.deepEqual(cleared.json(), { cleared: 2 });
  assert.deepEqual((await feed()).raises, []);

  // 结束：手机举手 410，画布与实时流不再展示举手，清空返回 410。
  assert.equal((await putRaise(three, true)).status, 200);
  await command('end');
  const endedRaise = await putRaise(one, true);
  assert.equal(endedRaise.status, 410);
  assert.equal((await endedRaise.json()).code, 'INTERACTION_ENDED');
  assert.deepEqual((await display()).raises, []);
  // 控台 feed 保留记录用于复盘，但手机实时流不再展示。
  assert.deepEqual((await feed()).raises.map((item: { authorName: string }) => item.authorName), ['王五']);
  assert.deepEqual((await state(three)).live.raises, []);
  const endedClear = await app.inject({ method: 'DELETE', url: interaction + '/raises' });
  assert.equal(endedClear.statusCode, 410);
  assert.equal(endedClear.json().code, 'INTERACTION_ENDED');
  // 结束后入口已关闭：不能再改开关。
  const endedSwitch = await raiseSwitch({ entryVersion: qrVersion, enabled: false });
  assert.equal(endedSwitch.statusCode, 410, endedSwitch.body);
});
