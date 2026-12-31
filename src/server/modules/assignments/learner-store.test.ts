import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingAction } from '../../../contracts/meeting.ts';
import { createStudentStore } from '../imports/student-import-service.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createLearnerStore } from './learner-store.ts';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const students = createStudentStore(db);
  const meetings = createMeetingStore(db, () => false);
  const learner = createLearnerStore(db, () => 123_456);
  let current = meetings.getCurrent();
  function command(action: MeetingAction) {
    current = meetings.applyCommand(current.id, { ...action, requestId: randomUUID(), expectedRevision: current.revision });
    return current;
  }
  return { db, learner, meetings, students, command, meetingId: current.id };
}

const values = { learned: '学会安排时间', acquired: '练习协作', reflection: '  还想多练习。\r\n下一次先做准备。  ' };
const input = (expectedRevision: number | null = null) => ({ requestId: randomUUID(), expectedRevision, values });

test('learner submissions are unique per bound student and meeting and updates are versioned', t => {
  const { learner, students, command, meetingId } = setup(t);
  const student = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '甲' });
  const other = students.createStudent(randomUUID(), { 姓名: '同名', 班级: '乙' });
  const initial = input();
  assert.throws(() => learner.save(meetingId, student.id, initial), { code: 'INTERACTION_ENDED' });
  command({ action: 'start' });
  assert.throws(() => learner.save(meetingId, student.id, { ...initial, studentId: other.id }), { code: 'INVALID_LEARNER_REQUEST' });
  assert.throws(() => learner.save(meetingId, student.id, {
    ...initial, values: { learned: '', acquired: ' ', reflection: '\n' },
  }), { code: 'INVALID_LEARNER_REQUEST' });
  const saved = learner.save(meetingId, student.id, initial);
  assert.deepEqual(saved, {
    values: { ...values, reflection: '还想多练习。\n下一次先做准备。' }, revision: 1, updatedAt: 123_456,
  });
  assert.deepEqual(learner.save(meetingId, student.id, initial), saved);
  assert.equal(learner.read(meetingId, other.id), null);
  assert.throws(() => learner.save(meetingId, student.id, { ...initial, values: { ...values, learned: '更换内容' } }), {
    code: 'LEARNER_REQUEST_CONFLICT',
  });
  const update = { ...input(1), values: { learned: '新内容', acquired: '', reflection: '' } };
  const changed = learner.save(meetingId, student.id, update);
  assert.deepEqual(learner.save(meetingId, student.id, update), changed);
  assert.equal(changed.revision, 2);
  assert.throws(() => learner.save(meetingId, student.id, input(1)), { code: 'LEARNER_REVISION_CONFLICT' });
  command({ action: 'pause' });
  assert.deepEqual(learner.read(meetingId, student.id), changed);
  // 课间休息只读：暂停期间不能保存，恢复上课后继续。
  assert.throws(() => learner.save(meetingId, student.id,
    { ...input(2), values: { learned: '暂停中保存', acquired: '', reflection: '' } }),
  { statusCode: 409, code: 'INTERACTION_PAUSED' });
  command({ action: 'resume' });
  const afterResume = learner.save(meetingId, student.id,
    { ...input(2), values: { learned: '恢复后保存', acquired: '', reflection: '' } });
  assert.equal(afterResume.revision, 3);
  command({ action: 'end' });
  assert.throws(() => learner.save(meetingId, student.id, input(3)), { code: 'INTERACTION_ENDED' });
  assert.equal(learner.list(student.id, 1).records.length, 1);
  assert.equal(learner.list(other.id, 1).records.length, 0);
});

test('the student archive preserves prior learner records after a meeting changes or is removed', t => {
  const { db, learner, meetings, students, command, meetingId } = setup(t);
  const student = students.createStudent(randomUUID(), { 姓名: '学生' });
  command({ action: 'update-metadata', topic: '学习回顾', speaker: '' });
  command({ action: 'start' });
  const saved = learner.save(meetingId, student.id, input());
  command({ action: 'end' });
  const next = command({ action: 'exit' });
  meetings.deleteArchive(meetingId);
  assert.throws(() => learner.save(meetingId, student.id, input(1)), { code: 'INTERACTION_ENDED' });
  assert.equal(learner.read(next.id, student.id), null);
  assert.deepEqual(createLearnerStore(db).list(student.id, 1), {
    records: [{ ...saved, meetingId, meetingTopic: '学习回顾' }], page: 1, hasMore: false,
  });
});

test('the host can read a removed student’s learner archive while new phone writes are rejected', t => {
  const { learner, students, command, meetingId } = setup(t);
  const student = students.createStudent(randomUUID(), { 姓名: '学生' });
  command({ action: 'update-metadata', topic: '学习回顾', speaker: '' });
  command({ action: 'start' });
  const saved = learner.save(meetingId, student.id, input());

  students.removeStudent(student.id, student.revision);

  assert.throws(() => learner.save(meetingId, student.id, input(1)), { code: 'STUDENT_NOT_FOUND' });
  assert.deepEqual(learner.list(student.id, 1), {
    records: [{ ...saved, meetingId, meetingTopic: '学习回顾' }], page: 1, hasMore: false,
  });
});

test('学习生名单按学生聚合真实提交，含姓名班级与提交状态', t => {
  const { learner, students, command, meetingId } = setup(t);
  const submitter = students.createStudent(randomUUID(), { 姓名: '学习生甲', 班级: '一班' });
  const idle = students.createStudent(randomUUID(), { 姓名: '未提交者', 班级: '二班' });
  command({ action: 'start' });
  learner.save(meetingId, submitter.id, input());
  // 同一学生另一场会议的提交（换 current）也计入总数。
  command({ action: 'end' });
  command({ action: 'exit' });
  const next = command({ action: 'start' });
  learner.save(next.id, submitter.id, input());

  const roster = learner.roster(1);
  assert.equal(roster.total, 2);
  const byId = new Map(roster.items.map(item => [item.studentId, item]));
  assert.equal(byId.get(submitter.id)!.name, '学习生甲');
  assert.equal(byId.get(submitter.id)!.className, '一班');
  assert.equal(byId.get(submitter.id)!.submittedCount, 2);
  assert.equal(byId.get(idle.id)!.submittedCount, 0);
  assert.equal(byId.get(idle.id)!.lastSubmittedAt, null);

  // 导出：批量含两场提交的原文与姓名班级，单体只含该学生。
  const allRows = learner.exportRows();
  assert.equal(allRows.length, 2);
  assert.ok(allRows.every(row => row.name === '学习生甲' && row.className === '一班'));
  assert.deepEqual(allRows.map(row => row.learned), [values.learned, values.learned]);
  assert.equal(allRows[0].reflection, values.reflection.trim().replace(/\r\n/g, '\n'));
  assert.equal(learner.exportRows(submitter.id).length, 2);
  assert.equal(learner.exportRows(idle.id).length, 0);
});

test('学习生记录当前课程不可删，归档后按主键删除并同步导出与分页', t => {
  const { learner, students, command, meetingId } = setup(t);
  const student = students.createStudent(randomUUID(), { 姓名: '学习生甲', 班级: '一班' });
  command({ action: 'start' });
  learner.save(meetingId, student.id, input());
  assert.throws(() => learner.deleteSubmission(student.id, meetingId), { statusCode: 409, code: 'RECORD_IN_PROGRESS' });
  assert.throws(() => learner.deleteSubmission(student.id, 'missing-meeting'), { statusCode: 404, code: 'RECORD_NOT_FOUND' });
  assert.throws(() => learner.deleteSubmission('bad id', meetingId), { statusCode: 400, code: 'INVALID_LEARNER_REQUEST' });
  assert.throws(() => learner.deleteSubmission(student.id, 'bad id'), { statusCode: 400, code: 'INVALID_LEARNER_REQUEST' });

  const page = learner.exportPage(1);
  assert.equal(page.total, 1);
  assert.deepEqual(page.items.map(row => [row.studentId, row.meetingId]), [[student.id, meetingId]]);
  assert.throws(() => learner.exportPage(0), { statusCode: 400, code: 'INVALID_LEARNER_REQUEST' });

  command({ action: 'end' });
  command({ action: 'exit' });
  learner.deleteSubmission(student.id, meetingId);
  assert.equal(learner.read(meetingId, student.id), null);
  assert.equal(learner.exportRows().length, 0);
  assert.equal(learner.exportPage(1).total, 0);
  assert.throws(() => learner.deleteSubmission(student.id, meetingId), { statusCode: 404, code: 'RECORD_NOT_FOUND' });
});
