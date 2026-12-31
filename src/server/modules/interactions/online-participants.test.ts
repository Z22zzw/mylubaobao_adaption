import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { avatarForKey } from '../../../contracts/avatars.ts';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createApp } from '../../app.ts';
import { collectOnlineParticipants, type Participant } from './participant-core.ts';

const profile = (name: string) => ({ name, className: '' });

test('在线同学：过滤匿名与超窗，已绑定学生用学生头像与姓名，按最近活跃倒序并去重', () => {
  const identities = new Map<string, Participant>([
    ['k-anon', { id: 'p-anon', lastSeenAt: 29_000, hasInteracted: false }],
    ['k-zhang', { id: 'p-zhang', lastSeenAt: 25_000, hasInteracted: false, profile: profile(' 张三 ') }],
    ['k-li', { id: 'p-li', lastSeenAt: 29_500, hasInteracted: false, studentId: 'student-uuid-1' }],
    ['k-li-dupe', { id: 'p-li', lastSeenAt: 10_000, hasInteracted: false, studentId: 'student-uuid-1' }],
    ['k-stale', { id: 'p-stale', lastSeenAt: 0, hasInteracted: false, profile: profile('迟到同学') }],
    ['k-noname', { id: 'p-noname', lastSeenAt: 29_500, hasInteracted: false, profile: profile('   ') }],
  ]);
  const resolve = (studentId: string) => studentId === 'student-uuid-1'
    ? { id: studentId, name: '李四', className: '高一（1）班', avatar: 'student-3' as const } : null;
  const list = collectOnlineParticipants(identities, 30_000, 30_000, resolve);
  assert.deepEqual(list.map(item => item.name), ['李四', '张三']);
  assert.deepEqual(list[0], { participantId: 'p-li', name: '李四', avatar: 'student-3', studentId: 'student-uuid-1' });
  assert.equal(list[1].avatar, avatarForKey('p-zhang'));
  assert.equal(list[1].studentId, undefined);
});

test('在线同学：同一学生档案被两台设备绑定时按 studentId 去重，只显示最近活跃的一条', () => {
  const identities = new Map<string, Participant>([
    ['k-a', { id: 'p-a', lastSeenAt: 20_000, hasInteracted: false, studentId: 's-1' }],
    ['k-b', { id: 'p-b', lastSeenAt: 29_000, hasInteracted: false, studentId: 's-1' }],
    ['k-c', { id: 'p-c', lastSeenAt: 25_000, hasInteracted: false, profile: profile('王五') }],
  ]);
  const resolve = (studentId: string) => studentId === 's-1'
    ? { id: 's-1', name: '李四', className: '', avatar: 'student-3' as const } : null;
  const list = collectOnlineParticipants(identities, 30_000, 30_000, resolve);
  assert.deepEqual(list.map(item => item.name), ['李四', '王五']);
  assert.equal(list[0].participantId, 'p-b', '保留最近活跃的那条');
  assert.equal(list[0].studentId, 's-1');
});

test('在线同学：最多 24 人，保留最近活跃的 24 位', () => {
  const identities = new Map<string, Participant>();
  for (let index = 0; index < 30; index += 1) {
    identities.set('k' + index, { id: 'p' + index, lastSeenAt: 1_000 + index * 10, hasInteracted: false,
      profile: profile('同学' + index) });
  }
  const list = collectOnlineParticipants(identities, 2_000, 30_000);
  assert.equal(list.length, 24);
  assert.equal(list[0].name, '同学29');
  assert.equal(list[23].name, '同学6');
});

test('在线同学进入入口快照 metrics：30 秒窗口内上下线实时反映，匿名只计入人数', async (t) => {
  const address = '127.0.0.1';
  let now = 10_000;
  const app = createApp({ databasePath: ':memory:', interactionNow: () => now,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  const current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meet = '/api/meetings/' + current.id;
  const start = await app.inject({ method: 'POST', url: meet + '/commands', payload: {
    action: 'start', requestId: randomUUID(), expectedRevision: current.revision,
  } });
  assert.equal(start.statusCode, 200, start.body);
  const opened = await app.inject({ method: 'POST', url: meet + '/interaction/entry', payload: { address } });
  assert.equal(opened.statusCode, 200, opened.body);
  const entry = opened.json().entry;
  const joinUrl = new URL(entry.url);
  const join = async () => {
    const response = await fetch(joinUrl.origin + '/api/participant/join', {
      method: 'POST', signal: AbortSignal.timeout(2_000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: joinUrl.hash.slice(1) }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).token as string;
  };
  const alice = await join();
  const anonymous = await join();
  const bob = await join();
  const call = (token: string, path: string, method: 'GET' | 'PUT', body?: object) =>
    fetch(joinUrl.origin + path, {
      method, signal: AbortSignal.timeout(2_000),
      headers: { Connection: 'close', Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const metrics = async () => (await app.inject(meet + '/interaction/entry')).json().metrics;
  now = 11_000;
  assert.equal((await call(alice, '/api/participant/profile', 'PUT', { name: '张三', className: '一班' })).status, 200);
  now = 12_000;
  assert.equal((await call(bob, '/api/participant/profile', 'PUT', { name: '李四', className: '二班' })).status, 200);
  // 匿名连接只计入 online 数字，不进头像墙。
  const listed = await metrics();
  assert.equal(listed.online, 3);
  assert.equal(listed.interacting, 0);
  assert.deepEqual(listed.onlineParticipants.map((item: { name: string }) => item.name), ['李四', '张三']);
  assert.match(listed.onlineParticipants[0].avatar, /^student-[1-8]$/);
  assert.equal(typeof listed.onlineParticipants[0].participantId, 'string');
  assert.ok(anonymous);
  // 30 秒窗口到期后自动下线：名单省略字段（兼容旧快照），online 归零。
  now = 42_000;
  const expired = await metrics();
  assert.equal(expired.online, 0);
  assert.equal(expired.onlineParticipants, undefined);
  // 刷一次手机状态只续期该同学，名单只剩 TA。
  assert.equal((await call(alice, '/api/participant/state', 'GET')).status, 200);
  const single = await metrics();
  assert.equal(single.online, 1);
  assert.deepEqual(single.onlineParticipants.map((item: { name: string }) => item.name), ['张三']);
});


test('在线同学：有互动数据时按互动率降序、同分按最近活跃，并带出互动分与互动率', () => {
  const identities = new Map<string, Participant>([
    ['k-a', { id: 'p-a', lastSeenAt: 29_000, hasInteracted: true, profile: profile('甲') }],
    ['k-b', { id: 'p-b', lastSeenAt: 20_000, hasInteracted: true, profile: profile('乙') }],
    ['k-c', { id: 'p-c', lastSeenAt: 28_000, hasInteracted: false, profile: profile('丙') }],
    ['k-d', { id: 'p-d', lastSeenAt: 25_000, hasInteracted: true, profile: profile('丁') }],
  ]);
  const activity = { scores: new Map([['p-a', 2], ['p-b', 4], ['p-d', 2]]), total: 10 };
  const list = collectOnlineParticipants(identities, 30_000, 30_000, undefined, activity);
  assert.deepEqual(list.map(item => item.name), ['乙', '甲', '丁', '丙'], '乙分最高在前；甲丁同分按最近活跃；丙无互动垫底');
  assert.deepEqual(list.map(item => [item.interactionScore, item.interactionRate]),
    [[4, 40], [2, 20], [2, 20], [0, 0]]);
  // 不传活动数据时保持旧的最近活跃排序且不附互动字段。
  const plain = collectOnlineParticipants(identities, 30_000, 30_000);
  assert.deepEqual(plain.map(item => item.name), ['甲', '丙', '丁', '乙']);
  assert.equal('interactionScore' in plain[0]!, false);
});
