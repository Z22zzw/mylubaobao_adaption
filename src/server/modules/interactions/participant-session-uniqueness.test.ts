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
  studentSessionIdleMs, type ParticipantInvitation,
} from './participant-core.ts';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const clock = { now: 10_000 };
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  const meetingId = running.id;
  const studentId = randomUUID();
  const student = { id: studentId, name: '张三', className: '一班', avatar: avatarForKey(studentId) };
  const bound = new Map<string, string>();
  const released: string[] = [];
  function appFor(invitation: ParticipantInvitation) {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => participantError(error, reply));
    const core = createParticipantCore(store, () => invitation, () => clock.now, {
      roster: () => [student],
      has: id => id === studentId,
      onBind: (participantId, sid) => { bound.set(participantId, sid); },
      release: (participantId, sid) => { released.push(participantId + ':' + sid); bound.delete(participantId); },
    }, storePersistence(store, 'lan', () => meetingId));
    core.register(app, { capacityMessage: '本场加入人数已满。' });
    return { app, core };
  }
  return { store, meetingId, studentId, clock, bound, released, appFor };
}

test('学生身份唯一：同一档案同一时刻只允许一台手机登录；旧设备 15 分钟无活动自动释放，管理员可手动释放', async t => {
  const { meetingId, studentId, clock, bound, released, appFor } = setup(t);
  const { invite, invitation } = createParticipantInvitation(meetingId);
  const { app, core } = appFor(invitation);
  t.after(() => app.close());

  const call = (method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: object) => app.inject({
    method, url,
    ...(payload !== undefined ? { payload } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  const join = async () => {
    const response = await call('POST', '/api/participant/join', undefined, { invite });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().token as string;
  };
  const state = async (token: string) => (await call('GET', '/api/participant/state', token)).json();
  const bind = (token: string, id = studentId) => call('PUT', '/api/participant/student', token, { studentId: id });

  const phoneA = await join();
  assert.equal((await bind(phoneA)).statusCode, 200);
  assert.equal(bound.size, 1);

  // 第二台手机在旧设备活跃时选择同一学生：直接拒绝，旧设备不受影响。
  clock.now += 60_000;
  const phoneB = await join();
  const rejected = await bind(phoneB);
  assert.equal(rejected.statusCode, 409);
  assert.equal(rejected.json().code, 'STUDENT_ALREADY_BOUND');
  assert.equal((await state(phoneA)).student?.id, studentId);
  assert.equal((await state(phoneB)).student, null);

  // 旧设备仍有活动（14 分钟）时继续拒绝。
  clock.now += 14 * 60_000;
  assert.equal((await state(phoneA)).student?.id, studentId, '旧设备读取状态会续期活跃时间');
  assert.equal((await bind(phoneB)).statusCode, 409);

  // 旧设备超过 15 分钟无活动：新设备接管，旧设备的绑定被自动释放并清掉自动填充的身份。
  clock.now += studentSessionIdleMs + 60_000;
  const taken = await bind(phoneB);
  assert.equal(taken.statusCode, 200, taken.body);
  assert.equal(taken.json().student.id, studentId);
  assert.equal((await state(phoneA)).student, null, '旧设备回到未选本人');
  assert.equal((await state(phoneA)).profile, null);
  assert.equal((await state(phoneB)).student?.id, studentId);
  assert.deepEqual([...bound.values()], [studentId]);
  assert.equal(released.length, 1, '旧设备绑定触发一次释放');

  // 管理员手动释放：当前绑定设备立即回到未选本人，之后新设备可选同一学生。
  assert.equal(core.releaseStudent(studentId), 1);
  assert.equal((await state(phoneB)).student, null);
  assert.equal(released.length, 2);
  const phoneC = await join();
  assert.equal((await bind(phoneC)).statusCode, 200);
});
