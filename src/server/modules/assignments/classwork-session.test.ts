import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createClassworkSession } from './classwork-session.ts';

function fixture() {
  let time = 1_700_000_000_000;
  const received: unknown[][] = [];
  const assignments = {
    hasStudent: (id: string) => ['one', 'two', 'three'].includes(id),
    listParticipant: (_meetingId: string, _studentId: string, page = 1) => ({ records: [], total: 0, page, pageSize: 30 }),
    createParticipant: (...args: unknown[]) => {
      received.push(args);
      return { id: 'opaque-id' };
    },
  };
  const open = () => createClassworkSession({ meetingId: 'meeting', assignments, now: () => time });
  return { open, session: open(), received, advance: (milliseconds: number) => { time += milliseconds; }, now: () => time };
}

test('direct roster binding binds each student and phone once', () => {
  const { session } = fixture();
  // 随堂作业默认开启（主持人不需每次手动开放）。
  assert.deepEqual(session.status('first'), { bound: false, publications: [], submittedPublicationIds: [] });
  assert.throws(() => session.list('first', 1), { statusCode: 403, code: 'CLASSWORK_UNBOUND' });
  session.bindDirect('first', 'one');
  assert.deepEqual(session.status('first'), { bound: true, publications: [], submittedPublicationIds: [] });
  assert.deepEqual(session.list('first', 1).total, 0);
  assert.deepEqual(session.bindDirect('first', 'one'), 'one');
  assert.deepEqual(session.status('first'), { bound: true, publications: [], submittedPublicationIds: [] });
  assert.throws(() => session.bindDirect('second', 'one'), { statusCode: 409, code: 'CLASSWORK_ALREADY_BOUND' });
  assert.deepEqual(session.bindDirect('second', 'two'), 'two');
  assert.equal(session.boundStudentId('first'), 'one');
  assert.equal(session.boundStudentId('second'), 'two');
  assert.throws(() => session.bindDirect('third', 'unknown'), { statusCode: 404, code: 'STUDENT_NOT_FOUND' });
});

test('disable revokes status but preserves bindings within this entry', () => {
  const { session, open, received, now } = fixture();
  session.setEnabled(true);
  session.bindDirect('first', 'one');
  session.setEnabled(false);
  assert.equal(session.enabled(), false);
  assert.equal(session.status('first'), null);
  assert.equal(session.boundStudentId('first'), 'one');
  assert.equal(session.boundStudentId('second'), null);
  assert.throws(() => session.submit('first', randomUUID(), '标题', '正文'), { statusCode: 404, code: 'CLASSWORK_DISABLED' });
  session.setEnabled(true);
  assert.deepEqual(session.status('first'), { bound: true, publications: [], submittedPublicationIds: [] });
  const requestId = randomUUID();
  assert.deepEqual(session.submit('first', requestId, '标题', ' 正文\n '), { id: 'opaque-id' });
  assert.deepEqual(received, [['meeting', 'one', requestId, '标题', ' 正文\n ', now()]]);
  const newEntry = open();
  newEntry.setEnabled(true);
  assert.deepEqual(newEntry.status('first'), { bound: false, publications: [], submittedPublicationIds: [] });
  assert.equal(newEntry.boundStudentId('first'), null);
});

test('a non-occupying viewer binds a student and receives publications without consuming the slot', () => {
  const { session } = fixture();
  // 管理员绑定（occupy=false）：身份已绑定，能看状态/提交；但不占学生去重名额。
  assert.equal(session.bindDirect('admin', 'one', { occupy: false }), 'one');
  assert.deepEqual(session.status('admin'), { bound: true, publications: [], submittedPublicationIds: [] });
  assert.equal(session.boundStudentId('admin'), 'one');
  // 普通学生手机仍可绑定同一学生，并占用名额。
  assert.equal(session.bindDirect('student', 'one'), 'one');
  assert.equal(session.boundStudentId('student'), 'one');
  // 名额被普通学生占用后，其他手机不能再绑定同一学生；管理员视角不受影响。
  assert.throws(() => session.bindDirect('other', 'one'), { statusCode: 409, code: 'CLASSWORK_ALREADY_BOUND' });
  assert.equal(session.boundStudentId('admin'), 'one');
  // 管理员从占名额改为不占名额时释放名额，其他学生手机可选。
  session.bindDirect('student', 'two');
  assert.equal(session.bindDirect('other', 'one'), 'one');
});

test('a phone can rebind to another roster student, releasing the previous one', () => {
  const { session } = fixture();
  session.setEnabled(true);
  session.bindDirect('first', 'one');
  assert.equal(session.boundStudentId('first'), 'one');
  session.bindDirect('first', 'two');
  assert.equal(session.boundStudentId('first'), 'two');
  assert.deepEqual(session.bindDirect('second', 'one'), 'one');
  assert.equal(session.boundStudentId('second'), 'one');
});

test('多条作业：状态下发全部题目、最新一条兼容字段与已提交题目编号', () => {
  const first = { id: randomUUID(), title: '第一题', instructions: '完成对比一', publishedAt: 1_000 };
  const second = { id: randomUUID(), title: '第二题', instructions: '完成对比二', publishedAt: 2_000 };
  const session = createClassworkSession({
    meetingId: 'meeting',
    assignments: {
      hasStudent: id => id === 'one',
      listParticipant: (_meetingId, _studentId, page = 1) => ({ records: [], total: 0, page, pageSize: 30 }),
      createParticipant: () => ({ id: 'submission' }),
      readPublications: () => [second, first],
      readPublication: () => second,
      submittedPublicationIds: (_meetingId, studentId) => studentId === 'one' ? [first.id] : [],
    },
  });
  session.bindDirect('phone', 'one');
  assert.deepEqual(session.publications().map(item => item.id), [second.id, first.id]);
  assert.equal(session.publication()?.id, second.id);
  assert.deepEqual(session.status('phone'), {
    bound: true, publication: second, publications: [second, first], submittedPublicationIds: [first.id],
  });
});
