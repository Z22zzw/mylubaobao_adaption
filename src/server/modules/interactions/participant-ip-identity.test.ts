import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { avatarForKey } from '../../../contracts/avatars.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';
import {
  createParticipantCore, createParticipantInvitation, participantError, storePersistence,
  type ParticipantInvitation,
} from './participant-core.ts';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  const meetingId = running.id;
  const studentId = randomUUID();
  const student = { id: studentId, name: '张三', className: '一班', avatar: avatarForKey(studentId) };
  // 第二个学生档案：唯一性规则下同一学生不能同时在两台手机绑定，回环地址用例改用另一名学生。
  const loopbackStudentId = randomUUID();
  const loopbackStudent = { id: loopbackStudentId, name: '李四', className: '二班', avatar: avatarForKey(loopbackStudentId) };
  function appFor(invitation: ParticipantInvitation) {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => participantError(error, reply));
    const core = createParticipantCore(store, () => invitation, () => 2_000, {
      roster: () => [student, loopbackStudent], has: id => id === studentId || id === loopbackStudentId, onBind: () => {},
    }, storePersistence(store, 'lan', () => meetingId, { rememberIp: true }));
    core.register(app, { capacityMessage: '本场加入人数已满。' });
    return app;
  }
  return { store, meetingId, studentId, loopbackStudentId, appFor };
}

test('同一局域网 IP 已确认身份后再次扫码免二次输入，匿名与回环地址不记忆', async t => {
  const { store, meetingId, studentId, loopbackStudentId, appFor } = setup(t);
  const { invite, invitation } = createParticipantInvitation(meetingId);
  const app = appFor(invitation);
  t.after(() => app.close());

  const request = (method: string, url: string, remoteAddress: string, payload?: object, token?: string) => app.inject({
    method: method as 'GET' | 'POST' | 'PUT', url, remoteAddress,
    ...(payload !== undefined ? { payload } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  const join = async (ip: string) => {
    const response = await request('POST', '/api/participant/join', ip, { invite });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().token as string;
  };
  const state = async (token: string, ip: string) => {
    const response = await request('GET', '/api/participant/state', ip, undefined, token);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };

  // 未确认身份的匿名 join 不记忆：同 IP 两次扫码仍是两个独立匿名身份。
  const phoneIp = '192.168.1.23';
  const anonymousA = await join(phoneIp);
  const anonymousB = await join(phoneIp);
  assert.notEqual(anonymousA, anonymousB);
  assert.equal((await state(anonymousB, phoneIp)).student, null);

  // 绑定学生后，同 IP 再次扫码直接恢复已确认身份（免身份门），且复用的是同一个参与者。
  const bind = await request('PUT', '/api/participant/student', phoneIp, { studentId }, anonymousA);
  assert.equal(bind.statusCode, 200, bind.body);
  const remembered = await join(phoneIp);
  assert.notEqual(remembered, anonymousA, '每次扫码仍签发新 token');
  const restored = await state(remembered, phoneIp);
  assert.equal(restored.student?.id, studentId);
  assert.deepEqual(restored.profile, { name: '张三', className: '一班' });
  const asked = await request('POST', '/api/participant/questions', phoneIp,
    { clientMessageId: randomUUID(), text: '复用的还是同一个身份吗？' }, remembered);
  assert.equal(asked.statusCode, 200, asked.body);
  assert.equal((await state(anonymousA, phoneIp)).questions.length, 1, '新旧 token 指向同一参与者');

  // 其他 IP 不会拿到这份身份。
  const otherIp = '192.168.1.24';
  assert.equal((await state(await join(otherIp), otherIp)).student, null);

  // 回环地址不参与 IP 记忆（保证本机调试 / 自动化测试不会串号）。
  const loopback = '127.0.0.1';
  const local = await join(loopback);
  assert.equal((await request('PUT', '/api/participant/student', loopback, { studentId: loopbackStudentId }, local)).statusCode, 200);
  assert.equal((await state(await join(loopback), loopback)).student, null);

  // 自填身份（姓名非空）同样会被记住。
  const profileIp = '192.168.1.30';
  const profileToken = await join(profileIp);
  assert.equal((await request('PUT', '/api/participant/profile', profileIp,
    { name: '李四', className: '二班' }, profileToken)).statusCode, 200);
  assert.deepEqual((await state(await join(profileIp), profileIp)).profile, { name: '李四', className: '二班' });

  // 进程重启（新内存映射 + 同一持久化库）后，同 IP 仍能恢复身份。
  const restartedInvitation = createParticipantInvitation(meetingId);
  for (const identity of store.loadIdentities('lan', meetingId)) {
    restartedInvitation.invitation.identities.set(identity.tokenDigest, {
      id: identity.participantId, lastSeenAt: 2_000, hasInteracted: false,
      ...(identity.profile ? { profile: identity.profile } : {}),
      ...(identity.studentId ? { studentId: identity.studentId } : {}),
    });
  }
  const app3 = appFor(restartedInvitation.invitation);
  t.after(() => app3.close());
  const restartedJoin = await app3.inject({
    method: 'POST', url: '/api/participant/join', remoteAddress: phoneIp, payload: { invite: restartedInvitation.invite },
  });
  assert.equal(restartedJoin.statusCode, 200, restartedJoin.body);
  const restartedToken = restartedJoin.json().token as string;
  const restartedState = await app3.inject({
    method: 'GET', url: '/api/participant/state', remoteAddress: phoneIp,
    headers: { authorization: `Bearer ${restartedToken}` },
  });
  assert.equal(restartedState.statusCode, 200, restartedState.body);
  assert.equal(restartedState.json().student?.id, studentId);

  // 关闭入口 / 清理会议会清空 IP 记忆：同 IP 再次加入回到匿名。
  store.closeEntry('lan', meetingId);
  assert.equal((await state(await join(phoneIp), phoneIp)).student, null);
});
