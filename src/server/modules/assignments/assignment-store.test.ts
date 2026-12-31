import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingAction } from '../../../contracts/meeting.ts';
import { createStudentStore } from '../imports/student-import-service.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createAssignmentStore } from './assignment-store.ts';
import { createClassworkSession } from './classwork-session.ts';
import { avatarForStudentId } from '../../../contracts/avatars.ts';

function open(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const students = createStudentStore(db);
  const meetings = createMeetingStore(db, () => false, () => 5_000);
  const assignments = createAssignmentStore(db);
  let current = meetings.getCurrent();
  function command(action: MeetingAction) {
    current = meetings.applyCommand(current.id, { ...action, requestId: randomUUID(), expectedRevision: current.revision });
    return current;
  }
  return { db, students, meetings, assignments, command, draft: current };
}

function input(studentId: string, meetingId: string) {
  return { studentId, meetingId, title: ' 课堂练习 ', body: ' 第一行\r\n\t第二行\n ', submittedAt: Date.UTC(2026, 10, 10, 8, 30) };
}

test('assignments use stable references, allow an eligible meeting, and paginate without body text', t => {
  const { students, assignments, command, draft } = open(t);
  const first = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '甲班', 备注: '私人备注' });
  const second = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '乙班' });
  const fields = input(first.id, draft.id);
  const create = { ...fields, requestId: randomUUID() };
  assert.throws(() => assignments.create(create), { statusCode: 409, code: 'INVALID_MEETING' });
  assert.throws(() => assignments.create({ ...create, studentId: randomUUID() }), { statusCode: 404, code: 'STUDENT_NOT_FOUND' });

  command({ action: 'update-metadata', topic: '原会议主题', speaker: '演讲人' });
  command({ action: 'start' });
  assert.throws(() => assignments.create({ ...create, body: '含孤立\r回车' }), { statusCode: 400, code: 'INVALID_REQUEST' });
  const saved = assignments.create(create);
  assert.equal(saved.title, '课堂练习');
  assert.equal(saved.body, fields.body);
  assert.equal(saved.studentClass, '甲班');
  assert.equal(saved.meetingTitle, '原会议主题');
  assert.deepEqual(assignments.create(create), saved);
  assert.throws(() => assignments.create({ ...create, studentId: second.id }), { statusCode: 409, code: 'REQUEST_ID_REUSED' });

  command({ action: 'pause' });
  const other = assignments.create({ ...fields, studentId: second.id, requestId: randomUUID() });
  command({ action: 'end' });
  const archived = assignments.create({ ...fields, requestId: randomUUID(), submittedAt: fields.submittedAt - 1 });
  assert.equal(assignments.detail(archived.id).meetingId, draft.id);
  students.patchStudent(first.id, first.revision, { 姓名: '更新姓名', 班级: '新班' });
  assert.equal(assignments.detail(saved.id).studentName, '更新姓名');
  const page = assignments.list();
  assert.equal(page.total, 3);
  assert.deepEqual(page.records.map(record => record.id), [other.id, saved.id, archived.id]);
  assert.ok(page.records.every(record => !Object.hasOwn(record, 'body')));
  assert.equal(page.records[1].studentClass, '新班');
  assert.deepEqual(assignments.options().students.items, [
    { id: second.id, name: '同名', className: '乙班' }, { id: first.id, name: '更新姓名', className: '新班' },
  ]);
});

test('meeting deletion preserves the original text and versioned assignment, which can be re-linked', t => {
  const { db, students, meetings, assignments, command, draft } = open(t);
  const student = students.createStudent(randomUUID(), { 姓名: '学生' });
  command({ action: 'update-metadata', topic: '保留的会议标题', speaker: '' });
  command({ action: 'start' });
  const fields = input(student.id, draft.id);
  const request = { ...fields, requestId: randomUUID() };
  const saved = assignments.create(request);
  assert.throws(() => assignments.patch(saved.id, { ...fields, expectedRevision: saved.revision, meetingId: null }),
    { statusCode: 409, code: 'INVALID_MEETING' });
  command({ action: 'end' });
  const next = command({ action: 'exit' });
  meetings.deleteArchive(draft.id);
  const detached = assignments.detail(saved.id);
  assert.deepEqual(detached, { ...saved, meetingId: null, revision: saved.revision + 1 });
  assert.deepEqual(assignments.create(request), detached);
  assert.throws(() => assignments.patch(saved.id, { ...fields, expectedRevision: saved.revision, meetingId: null }),
    { statusCode: 409, code: 'ASSIGNMENT_CONFLICT' });
  const edited = assignments.patch(saved.id, { ...fields, expectedRevision: detached.revision, meetingId: null, body: '修改正文\n' });
  assert.equal(edited.meetingTitle, '保留的会议标题');
  assert.equal(edited.body, '修改正文\n');
  assert.throws(() => assignments.patch(saved.id, { ...fields, expectedRevision: edited.revision, meetingId: next.id }),
    { statusCode: 409, code: 'INVALID_MEETING' });
  command({ action: 'update-metadata', topic: '新会议', speaker: '' });
  command({ action: 'start' });
  const relinked = assignments.patch(saved.id, { ...fields, expectedRevision: edited.revision, meetingId: next.id });
  assert.equal(relinked.meetingId, next.id);
  assert.equal(relinked.meetingTitle, '新会议');
  assert.throws(() => db.prepare('DELETE FROM students WHERE id = ?').run(student.id), /FOREIGN KEY constraint failed/);
});

test('selection pages are independent and exclude all draft meetings', t => {
  const { students, assignments, command, draft } = open(t);
  assert.deepEqual(assignments.options().meetings.items, []);
  const firstStudent = students.createStudent(randomUUID(), { 班级: '甲班' });
  command({ action: 'exit' });
  for (let i = 0; i < 30; i++) {
    students.createStudent(randomUUID(), { 姓名: `学生 ${i}` });
    command({ action: 'start' });
    command({ action: 'end' });
    command({ action: 'exit' });
  }
  const current = command({ action: 'start' });
  const result = assignments.options(2, 1);
  assert.deepEqual(result.students, { items: [{ id: firstStudent.id, name: '', className: '甲班' }], total: 31, page: 2, pageSize: 30 });
  assert.equal(result.meetings.total, 31);
  assert.equal(result.meetings.items.length, 30);
  assert.equal(result.meetings.items[0].id, current.id);
  assert.equal(result.meetings.items[0].phase, 'running');
  assert.equal(assignments.options(1, 2).meetings.items.length, 1);
  assert.ok(![...result.meetings.items, ...assignments.options(1, 2).meetings.items].some(item => item.id === draft.id));
});

test('removed students remain on existing assignments but cannot be newly selected', t => {
  const { students, assignments, command, draft } = open(t);
  const retained = students.createStudent(randomUUID(), { 姓名: '在册学生', 班级: '甲班' });
  const removed = students.createStudent(randomUUID(), { 姓名: '历史学生', 班级: '乙班' });
  command({ action: 'start' });
  const fields = input(removed.id, draft.id);
  const request = { ...fields, requestId: randomUUID() };
  const saved = assignments.create(request);
  const existing = assignments.create({ ...fields, studentId: retained.id, requestId: randomUUID() });

  students.removeStudent(removed.id, removed.revision);

  assert.deepEqual(assignments.options().students, {
    items: [{ id: retained.id, name: '在册学生', className: '甲班' }], total: 1, page: 1, pageSize: 30,
  });
  assert.throws(() => assignments.create({ ...fields, requestId: randomUUID() }), { code: 'STUDENT_NOT_FOUND' });
  assert.throws(() => assignments.patch(existing.id, { ...fields, expectedRevision: existing.revision }),
    { code: 'STUDENT_NOT_FOUND' });
  assert.deepEqual(assignments.create(request), saved);
  const corrected = assignments.patch(saved.id, { ...fields, expectedRevision: saved.revision, body: '历史作业更正' });
  assert.equal(corrected.body, '历史作业更正');
  const summary = assignments.list().records.find(record => record.id === saved.id);
  assert.equal(summary?.studentName, '历史学生');
  assert.equal(summary?.studentClass, '乙班');
});

test('removed students lose phone authorization within the current entry', t => {
  const { students, assignments, command, draft } = open(t);
  const removed = students.createStudent(randomUUID(), { 姓名: '已绑定学生' });
  const eligible = students.createStudent(randomUUID(), { 姓名: '新绑定学生' });
  command({ action: 'start' });
  const session = createClassworkSession({ meetingId: draft.id, assignments });
  session.setEnabled(true);
  session.bindDirect('phone', removed.id);
  const stored = session.submit('phone', randomUUID(), '作业', '正文');

  students.removeStudent(removed.id, removed.revision);

  assert.deepEqual(session.status('phone'), { bound: false, publications: [], submittedPublicationIds: [] });
  assert.equal(session.boundStudentId('phone'), null);
  assert.equal(assignments.detail(stored.id).studentName, '已绑定学生');
  session.bindDirect('phone', eligible.id);
  assert.equal(session.boundStudentId('phone'), eligible.id);
  assert.equal(session.list('phone').total, 0);
  assert.throws(() => session.bindDirect('other-phone', removed.id), { code: 'STUDENT_NOT_FOUND' });
  students.removeStudent(eligible.id, eligible.revision);
  assert.deepEqual(session.status('phone'), { bound: false, publications: [], submittedPublicationIds: [] });
  assert.equal(session.boundStudentId('phone'), null);
  assert.throws(() => session.list('phone'), { code: 'CLASSWORK_UNBOUND' });
  assert.throws(() => session.submit('phone', randomUUID(), '作业', '新正文'), { code: 'CLASSWORK_UNBOUND' });
});

test('phone receipts are scoped to original meeting and student, and only still-matching phone records are visible', t => {
  const { students, meetings, assignments, command, draft } = open(t);
  const first = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '一班' });
  const second = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '二班' });
  command({ action: 'start' });
  const fields = input(first.id, draft.id);
  const clientId = randomUUID();
  assignments.create({ ...fields, requestId: clientId });
  const received = assignments.createParticipant(draft.id, first.id, clientId, fields.title, fields.body, fields.submittedAt);
  const another = assignments.createParticipant(draft.id, second.id, clientId, fields.title, fields.body, fields.submittedAt);
  assert.notEqual(received.id, another.id);
  assert.deepEqual(Object.keys(received), ['id']);
  assert.deepEqual(assignments.createParticipant(draft.id, first.id, clientId, fields.title, fields.body, fields.submittedAt + 1000), received);
  assert.throws(() => assignments.createParticipant(draft.id, first.id, clientId, fields.title, '换过的正文', fields.submittedAt),
    { statusCode: 409, code: 'REQUEST_ID_REUSED' });
  assert.deepEqual(assignments.listParticipant(draft.id, first.id), {
    records: [{ id: received.id, title: fields.title.trim(), body: fields.body, submittedAt: fields.submittedAt }], total: 1, page: 1, pageSize: 30,
  });
  assert.equal(assignments.listParticipant(draft.id, second.id).records[0].id, another.id);
  command({ action: 'pause' });
  // 课间休息不接收提交：新提交与同一提交编号的幂等重试都返回 409 课间提示，恢复上课后才能继续。
  assert.throws(() => assignments.createParticipant(draft.id, first.id, clientId, fields.title, fields.body, fields.submittedAt),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.throws(() => assignments.createParticipant(draft.id, second.id, randomUUID(), fields.title, fields.body, fields.submittedAt),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  command({ action: 'resume' });
  assert.deepEqual(assignments.createParticipant(draft.id, first.id, clientId, fields.title, fields.body, fields.submittedAt), received);
  const afterResume = assignments.createParticipant(draft.id, second.id, randomUUID(), fields.title, fields.body, fields.submittedAt);
  assert.equal(assignments.listParticipant(draft.id, first.id).total, 1);
  const corrected = assignments.patch(received.id, { ...fields, expectedRevision: 1, body: '主持人更正' });
  assert.equal(assignments.listParticipant(draft.id, first.id).records[0].body, corrected.body);
  const moved = assignments.patch(received.id, { ...fields, expectedRevision: corrected.revision, studentId: second.id });
  assert.equal(assignments.listParticipant(draft.id, first.id).total, 0);
  assert.deepEqual(assignments.listParticipant(draft.id, second.id).records.map(item => item.id), [afterResume.id, another.id]);

  command({ action: 'end' });
  assert.throws(() => assignments.createParticipant(draft.id, first.id, clientId, fields.title, fields.body, fields.submittedAt),
    { statusCode: 410, code: 'INTERACTION_ENDED' });
  command({ action: 'exit' });
  const next = command({ action: 'start' });
  const latest = assignments.createParticipant(next.id, first.id, clientId, fields.title, fields.body, fields.submittedAt);
  assignments.patch(received.id, { ...fields, meetingId: next.id, expectedRevision: moved.revision });
  assert.deepEqual(assignments.listParticipant(next.id, first.id).records.map(item => item.id), [latest.id]);
  meetings.deleteArchive(draft.id);
  assert.equal(assignments.detail(another.id).meetingId, null);
  assert.equal(assignments.detail(another.id).body, fields.body);
  assert.equal(assignments.listParticipant(draft.id, second.id).total, 0);
});

test('档案库作业总览只统计手机真实提交，后台手工录入不进入名单', t => {
  const { students, assignments, command, draft } = open(t);
  const phone = students.createStudent(randomUUID(), { 姓名: '手机提交者', 班级: '甲班' });
  const manual = students.createStudent(randomUUID(), { 姓名: '手工录入者', 班级: '乙班' });
  const idle = students.createStudent(randomUUID(), { 姓名: '未提交者', 班级: '丙班' });
  command({ action: 'start' });

  // 后台手工录入：不写关联表，不应计入总览。
  assignments.create({ ...input(manual.id, draft.id), requestId: randomUUID() });
  // 手机真实提交：两次不同 clientSubmissionId，计为两份。
  const base = input(phone.id, draft.id);
  assignments.createParticipant(draft.id, phone.id, randomUUID(), base.title, base.body, base.submittedAt);
  assignments.createParticipant(draft.id, phone.id, randomUUID(), base.title, base.body, base.submittedAt + 5000);

  const roster = assignments.roster(1);
  assert.equal(roster.total, 3);
  const byId = new Map(roster.items.map(item => [item.studentId, item]));
  assert.equal(byId.get(phone.id)!.name, '手机提交者');
  assert.equal(byId.get(phone.id)!.className, '甲班');
  assert.equal(byId.get(phone.id)!.submittedCount, 2);
  assert.equal(byId.get(phone.id)!.lastSubmittedAt, base.submittedAt + 5000);
  assert.equal(byId.get(manual.id)!.submittedCount, 0, '后台手工录入不应计入真实提交');
  assert.equal(byId.get(manual.id)!.lastSubmittedAt, null);
  assert.equal(byId.get(idle.id)!.submittedCount, 0);

  // 按学生看详情：只有真实提交，不含后台手工录入。
  const details = assignments.listByStudent(phone.id);
  assert.equal(details.length, 2);
  assert.ok(details.every(item => item.studentId === phone.id));
  assert.equal(assignments.listByStudent(manual.id).length, 0);

  // 导出：批量只含手机真实提交（手工录入的正文不混入），单体只含该学生。
  const allRows = assignments.exportRows();
  assert.equal(allRows.length, 2, '批量导出只含两条手机真实提交');
  assert.ok(allRows.every(row => row.name === '手机提交者'));
  assert.deepEqual(allRows.map(row => row.body), [base.body, base.body]);
  const oneRows = assignments.exportRows(phone.id);
  assert.equal(oneRows.length, 2);
  assert.equal(assignments.exportRows(manual.id).length, 0, '单体导出不含后台手工录入');
});

test('大屏卡片流按会议隔离真实提交，并按提交时间倒序', t => {
  const { students, assignments, command, draft } = open(t);
  const student = students.createStudent(randomUUID(), { 姓名: '卡片学生', 班级: '甲班' });
  command({ action: 'start' });
  const first = input(student.id, draft.id);
  assignments.createParticipant(draft.id, student.id, randomUUID(), first.title, '第一场正文', first.submittedAt);

  command({ action: 'end' });
  const next = command({ action: 'exit' });
  command({ action: 'start' });
  const second = input(student.id, next.id);
  assignments.createParticipant(next.id, student.id, randomUUID(), second.title, '第二场正文', second.submittedAt + 60_000);

  const currentRows = assignments.exportRows(undefined, draft.id);
  assert.equal(currentRows.length, 1);
  assert.equal(currentRows[0].body, '第一场正文');
  const nextRows = assignments.exportRows(undefined, next.id);
  assert.equal(nextRows.length, 1);
  assert.equal(nextRows[0].body, '第二场正文');
  assert.equal(assignments.exportRows().length, 2);
  assert.throws(() => assignments.exportRows(undefined, 'bad id'), { statusCode: 400, code: 'INVALID_REQUEST' });
});

test('真实提交可删除：当前课程与非真实提交被拒，归档后级联清理并同步导出', t => {
  const { db, students, assignments, command, draft } = open(t);
  const student = students.createStudent(randomUUID(), { 姓名: '删除学生', 班级: '甲班' });
  command({ action: 'start' });
  const fields = input(student.id, draft.id);
  const phone = assignments.createParticipant(draft.id, student.id, randomUUID(), fields.title, '真实提交正文', fields.submittedAt);
  const manual = assignments.create({ ...fields, requestId: randomUUID() });

  assert.throws(() => assignments.deleteSubmission(manual.id), { statusCode: 404, code: 'NOT_FOUND' });
  assert.throws(() => assignments.deleteSubmission(phone.id), { statusCode: 409, code: 'RECORD_IN_PROGRESS' });
  assert.throws(() => assignments.deleteSubmission('bad id'), { statusCode: 400, code: 'INVALID_REQUEST' });

  const page = assignments.exportPage(1);
  assert.equal(page.total, 1);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, phone.id);
  assert.equal(page.items[0].meetingId, draft.id);
  assert.throws(() => assignments.exportPage(0), { statusCode: 400, code: 'INVALID_PAGE' });

  command({ action: 'end' });
  command({ action: 'exit' });
  assignments.deleteSubmission(phone.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM participant_assignment_submissions').get()?.total, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS total FROM assignment_classwork_publications').get() as { total: number }).total, 0);
  assert.equal(assignments.exportRows().length, 0);
  assert.throws(() => assignments.deleteSubmission(phone.id), { statusCode: 404, code: 'NOT_FOUND' });
});

test('同一场次可连续发布多条作业：按时间倒序下发，按题目编号提交与撤回，导出携带头像', t => {
  const { students, assignments, command, draft } = open(t);
  const student = students.createStudent(randomUUID(), { 姓名: '多题学生', 班级: '甲班' });
  command({ action: 'start' });
  const first = assignments.publishClasswork(draft.id, '第一题', '要求一', 1_000);
  const second = assignments.publishClasswork(draft.id, '第二题', '要求二', 2_000);
  assert.deepEqual(assignments.readPublications(draft.id).map(item => item.id), [second.id, first.id]);
  assert.equal(assignments.readPublication(draft.id)?.id, second.id);

  // 提交必须精确指向一条仍在发布的题目，且标题与题目一致；没有题目时保留自由提交。
  assert.throws(() => assignments.createParticipant(draft.id, student.id, randomUUID(), '第一题', '正文', 3_000),
    { code: 'CLASSWORK_PUBLICATION_CHANGED' });
  assert.throws(() => assignments.createParticipant(draft.id, student.id, randomUUID(), '第二题', '正文', 3_000, first.id),
    { code: 'CLASSWORK_PUBLICATION_CHANGED' });
  const done = assignments.createParticipant(draft.id, student.id, randomUUID(), '第一题', '第一题正文', 3_000, first.id);
  assert.deepEqual(assignments.submittedPublicationIds(draft.id, student.id), [first.id]);
  assert.equal(assignments.detail(done.id).publication?.id, first.id);

  // 撤回一条不影响另一条；已提交记录的题目关联保留。
  assignments.withdrawClasswork(draft.id, first.id, 4_000);
  assert.deepEqual(assignments.readPublications(draft.id).map(item => item.id), [second.id]);
  assert.equal(assignments.submittedPublicationIds(draft.id, student.id).length, 1);
  assert.equal(assignments.detail(done.id).publication?.id, first.id);

  // 导出提交卡片带稳定头像，与现场互动头像同源。
  const rows = assignments.exportRows(undefined, draft.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].avatar, avatarForStudentId(student.id));
});
