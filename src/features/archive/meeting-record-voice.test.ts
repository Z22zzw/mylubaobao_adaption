import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesExportMeetingRecordCommand, matchesLatestMeetingRecordCommand } from './meeting-record-voice.ts';

test('recognizes only the full command to open the latest classroom record', () => {
  assert.equal(matchesLatestMeetingRecordCommand('打开最近一堂课堂记录'), true);
  assert.equal(matchesLatestMeetingRecordCommand(' 打开最近一堂　课堂记录。\n'), true);
  for (const text of ['', '打开课堂记录', '打开最近一堂课堂档案', '不要打开最近一堂课堂记录',
    '打开最近一堂课堂记录；导出会议资料', '打开最近一堂课堂记录。打开最近一堂课堂记录。', '打开最近一场会议记录']) {
    assert.equal(matchesLatestMeetingRecordCommand(text), false, text);
  }
});

test('recognizes only the command to prepare an export of the open meeting', () => {
  assert.equal(matchesExportMeetingRecordCommand('导出会议资料'), true);
  assert.equal(matchesExportMeetingRecordCommand(' 导出　会议资料。\n'), true);
  for (const text of ['', '导出', '导出最近一场会议资料', '不要导出会议资料', '确认导出',
    '导出会议资料；删除会议', '导出会议资料。导出会议资料。']) {
    assert.equal(matchesExportMeetingRecordCommand(text), false, text);
  }
});
