import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssignmentExportRow } from '../../contracts/submission-export.ts';
import type { InteractionQuestion } from '../../contracts/interaction.ts';
import { groupClasswork } from './classwork-group.ts';

function row(name: string, className: string, submittedAt: number, body: string): AssignmentExportRow {
  return {
    id: `a-${submittedAt}`, meetingId: 'meeting-1', name, className, meetingTitle: '测试会议', title: `作业 ${submittedAt}`,
    body, submittedAt, avatar: 'student-1',
  };
}

function question(sequence: number, authorName: string, text: string): InteractionQuestion {
  return { id: `q${sequence}`, sequence, text, createdAt: sequence, authorName };
}

test('同一学生多次提交归为一张卡片，正文不覆盖、按时间倒序排列', () => {
  const students = groupClasswork([
    row('徐建普', '初二1班', 1_000, '第一次提交'),
    row('徐建普', '初二1班', 3_000, '第三次提交'),
    row('徐建普', '初二1班', 2_000, '第二次提交'),
  ], [], []);

  assert.equal(students.length, 1);
  assert.equal(students[0].submissions.length, 3);
  assert.deepEqual(students[0].submissions.map(item => item.body), ['第三次提交', '第二次提交', '第一次提交']);
  assert.deepEqual(students[0].submissions.map(item => item.submittedAt), [3_000, 2_000, 1_000]);
});

test('同名不同班各自成卡，缺失姓名的提交合并到未填写姓名卡', () => {
  const students = groupClasswork([
    row('张三', '初二1班', 2_000, '一班'),
    row('张三', '初二2班', 1_000, '二班'),
    row('', '', 500, '匿名一'),
    row('', '', 600, '匿名二'),
  ], [], []);

  assert.equal(students.length, 3);
  assert.deepEqual(students.map(student => student.className), ['初二1班', '初二2班', '']);
  assert.equal(students[2].name, '未填写姓名');
  assert.equal(students[2].submissions.length, 2);
});

test('卡片按最近一次提交倒序排，提问与心得按真名归到对应学生', () => {
  const students = groupClasswork([
    row('李四', '初二1班', 1_000, '早交'),
    row('王五', '初二1班', 5_000, '晚交'),
  ], [question(1, '李四', '提一个问题')], [question(2, '李四', '写一条心得')]);

  assert.deepEqual(students.map(student => student.name), ['王五', '李四']);
  const li = students.find(student => student.name === '李四');
  assert.equal(li?.questions.length, 1);
  assert.equal(li?.reflections.length, 1);
});
