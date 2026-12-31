import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWorkbook } from '../imports/xlsx.ts';
import { assignmentWorkbook, learnerWorkbook } from './submission-export.ts';

test('课堂作业导出为可读取的 xlsx：表头、真实正文、中文与换行保留', () => {
  const bytes = assignmentWorkbook([
    { id: 'a1', meetingId: 'm1', name: '张三', className: '甲班', meetingTitle: '公开课', title: '第一题', body: '第一行\n第二行', submittedAt: Date.UTC(2026, 11, 11, 8, 30), avatar: 'student-1' },
  ]);
  const [sheet] = readWorkbook(bytes);
  assert.equal(sheet.name, '提交记录');
  assert.deepEqual(sheet.rows[0].values, ['姓名', '班级', '会议', '作业标题', '作业正文', '提交时间']);
  assert.equal(sheet.rows[1].values[0], '张三');
  assert.equal(sheet.rows[1].values[3], '第一题');
  assert.equal(sheet.rows[1].values[4], '第一行\n第二行', '换行正文原样保留');
});

test('学习生导出为可读取的 xlsx：三项原文与姓名班级', () => {
  const bytes = learnerWorkbook([
    {
      studentId: 's1', meetingId: 'm1',
      name: '李四', className: '乙班', meetingTopic: '第二场',
      learned: '学了 A', acquired: '习得 B', reflection: '感受 C', updatedAt: Date.UTC(2026, 11, 11, 9, 0),
    },
  ]);
  const [sheet] = readWorkbook(bytes);
  assert.deepEqual(sheet.rows[0].values, ['姓名', '班级', '会议', '学到了什么', '习得了什么', '学习感受', '更新时间']);
  assert.deepEqual(sheet.rows[1].values.slice(0, 6),
    ['李四', '乙班', '第二场', '学了 A', '习得 B', '感受 C']);
});

test('空提交也产出仅含表头的工作簿，不会生成空文件', () => {
  const [sheet] = readWorkbook(assignmentWorkbook([]));
  assert.equal(sheet.rows.length, 1);
  assert.equal(sheet.rows[0].values[0], '姓名');
});
