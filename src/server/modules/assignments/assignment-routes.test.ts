import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import type { MeetingAction } from '../../../contracts/meeting.ts';
import type { AssignmentStreamPage, LearnerStreamPage } from '../../../contracts/submission-export.ts';
import { createStudentStore } from '../imports/student-import-service.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { registerAssignmentRoutes } from './assignment-routes.ts';
import { createAssignmentStore } from './assignment-store.ts';
import { createLearnerStore } from './learner-store.ts';

async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const students = createStudentStore(db);
  const meetings = createMeetingStore(db, () => false);
  const assignments = createAssignmentStore(db);
  const learner = createLearnerStore(db);
  registerAssignmentRoutes(app, assignments, learner);
  let current = meetings.getCurrent();
  const command = (action: MeetingAction) => {
    current = meetings.applyCommand(current.id, { ...action, requestId: randomUUID(), expectedRevision: current.revision });
    return current;
  };
  return { db, app, students, assignments, learner, command, draft: current };
}

test('卡片流按页返回总数，超出单页的记录可继续翻页且不再被截断', async t => {
  const { app, students, assignments, learner, command, draft } = await fixture(t);
  const student = students.createStudent(randomUUID(), { 姓名: '卡片学生', 班级: '甲班' });
  command({ action: 'start' });
  const base = Date.UTC(2026, 11, 20, 8, 0);
  for (let i = 0; i < 26; i++) {
    assignments.createParticipant(draft.id, student.id, randomUUID(), '课堂作业', `第 ${i} 份正文`, base + i * 1_000);
    if (i < 26) {
      const learnerStudent = i === 0 ? student : students.createStudent(randomUUID(), { 姓名: `学习生 ${i}` });
      learner.save(draft.id, learnerStudent.id, {
        requestId: randomUUID(), expectedRevision: null,
        values: { learned: `第 ${i} 条`, acquired: '', reflection: '' },
      });
    }
  }

  const first = await app.inject('/api/assignment-stream?page=1');
  assert.equal(first.statusCode, 200, first.body);
  const firstPage = first.json<AssignmentStreamPage>();
  assert.equal(firstPage.total, 26);
  assert.equal(firstPage.page, 1);
  assert.equal(firstPage.pageSize, 24);
  assert.equal(firstPage.items.length, 24);
  assert.equal(firstPage.items[0].body, '第 25 份正文', '按提交时间倒序');
  assert.ok(firstPage.items.every(row => row.id && row.meetingId === draft.id));

  const second = (await app.inject('/api/assignment-stream?page=2')).json<AssignmentStreamPage>();
  assert.equal(second.total, 26);
  assert.equal(second.items.length, 2);
  assert.deepEqual(second.items.map(row => row.body), ['第 1 份正文', '第 0 份正文']);
  assert.equal((await app.inject('/api/assignment-stream?page=0')).statusCode, 400);

  // 课堂作业按课堂归档：分组接口返回每堂课的提交份数与最近提交时间；按 meetingId 可直接取该堂学生提交。
  const groups = (await app.inject('/api/assignment-stream/groups')).json<Array<{
    meetingId: string; meetingTitle: string; count: number; lastSubmittedAt: number;
  }>>();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].meetingId, draft.id);
  assert.equal(groups[0].count, 26);
  assert.equal(groups[0].lastSubmittedAt, base + 25 * 1_000);
  const filtered = (await app.inject('/api/assignment-stream?page=1&meetingId=' + draft.id)).json<AssignmentStreamPage>();
  assert.equal(filtered.total, 26);
  assert.equal(filtered.items.length, 24);
  const emptyClass = (await app.inject('/api/assignment-stream?page=1&meetingId=missing-class')).json<AssignmentStreamPage>();
  assert.equal(emptyClass.total, 0);
  assert.equal(emptyClass.items.length, 0);

  // 大屏按会议取卡片流仍是数组形态，不受分页包装影响。
  const meetingRows = (await app.inject('/api/assignment-stream/' + draft.id)).json<Array<{ body: string }>>();
  assert.ok(Array.isArray(meetingRows));
  assert.equal(meetingRows.length, 26);

  const learnerFirst = (await app.inject('/api/learner-stream?page=1')).json<LearnerStreamPage>();
  assert.equal(learnerFirst.total, 26);
  assert.equal(learnerFirst.items.length, 24);
  assert.ok(learnerFirst.items.every(row => row.studentId && row.meetingId === draft.id));
  const learnerSecond = (await app.inject('/api/learner-stream?page=2')).json<LearnerStreamPage>();
  assert.equal(learnerSecond.items.length, 2);
  assert.equal((await app.inject('/api/learner-stream?page=0')).statusCode, 400);
});

test('删除接口：当前课程 409，归档课程 204、重复删除 404，删除后卡片流与导出同步', async t => {
  const { app, db, students, assignments, learner, command, draft } = await fixture(t);
  const student = students.createStudent(randomUUID(), { 姓名: '待删学生', 班级: '乙班' });
  command({ action: 'start' });
  const submitted = assignments.createParticipant(draft.id, student.id, randomUUID(), '课堂作业', '准备删除的正文',
    Date.UTC(2026, 11, 21, 8, 0));
  const learnerSaved = learner.save(draft.id, student.id, {
    requestId: randomUUID(), expectedRevision: null,
    values: { learned: '准备删除', acquired: '', reflection: '' },
  });
  assert.equal(learnerSaved.revision, 1);

  const currentAssignment = await app.inject({ method: 'DELETE', url: '/api/assignments/' + submitted.id });
  assert.equal(currentAssignment.statusCode, 409, currentAssignment.body);
  assert.equal(currentAssignment.json().code, 'RECORD_IN_PROGRESS');
  const currentLearner = await app.inject({ method: 'DELETE', url: `/api/students/${student.id}/learner/${draft.id}` });
  assert.equal(currentLearner.statusCode, 409, currentLearner.body);
  assert.equal(currentLearner.json().code, 'RECORD_IN_PROGRESS');

  command({ action: 'end' });
  command({ action: 'exit' });

  const removed = await app.inject({ method: 'DELETE', url: '/api/assignments/' + submitted.id });
  assert.equal(removed.statusCode, 204, removed.body);
  assert.equal(removed.body, '');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/assignments/' + submitted.id })).statusCode, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM participant_assignment_submissions').get()?.total, 0,
    '关联提交随外键级联清理');
  assert.equal((await app.inject('/api/assignment-stream?page=1')).json<AssignmentStreamPage>().total, 0);

  const removedLearner = await app.inject({ method: 'DELETE', url: `/api/students/${student.id}/learner/${draft.id}` });
  assert.equal(removedLearner.statusCode, 204, removedLearner.body);
  const repeated = await app.inject({ method: 'DELETE', url: `/api/students/${student.id}/learner/${draft.id}` });
  assert.equal(repeated.statusCode, 404, repeated.body);
  assert.equal(repeated.json().code, 'RECORD_NOT_FOUND');
  assert.equal((await app.inject('/api/learner-stream?page=1')).json<LearnerStreamPage>().total, 0);

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/assignments/bad%20id' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/students/bad%20id/learner/${draft.id}` })).statusCode, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/students/${student.id}/learner/bad%20id` })).statusCode, 400);
  assert.equal(assignments.exportRows().length, 0);
});
