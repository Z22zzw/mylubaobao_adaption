import assert from 'node:assert/strict';
import test from 'node:test';
import { minutesEmptyText } from './minutes-board-text.ts';

test('课堂纪要空态：只有请求在途才显示正在整理，其余时间说明正在听', () => {
  assert.equal(minutesEmptyText({ state: 'drafting', captionChars: 120, openChars: 80 }, true), '正在整理刚才的讲解…');
  assert.equal(minutesEmptyText({ state: 'finalizing', captionChars: 120, openChars: 80 }, true), '正在整理刚才的讲解…');
  assert.equal(minutesEmptyText({ state: 'idle', captionChars: 120, openChars: 80 }, true), '正在听，马上整理…');
  assert.equal(minutesEmptyText(undefined, true), '开始讲课后自动整理');
  assert.equal(minutesEmptyText({ state: 'idle', captionChars: 0, openChars: 0 }, true), '开始讲课后自动整理');
});

test('课堂纪要空态：不向观众暴露已记录字数与待整理字数', () => {
  for (const text of [
    minutesEmptyText({ state: 'idle', captionChars: 711, openChars: 41 }, true),
    minutesEmptyText({ state: 'idle', captionChars: 549, openChars: 0 }, true),
    minutesEmptyText({ state: 'drafting', captionChars: 711, openChars: 41 }, true),
  ]) {
    assert.ok(!/字/.test(text), '空态文案不得出现字数统计');
    assert.ok(!/待整理/.test(text), '空态文案不得出现待整理');
  }
});

test('课堂纪要空态：非上课态直接说明本场还没有阶段纪要', () => {
  assert.equal(minutesEmptyText({ state: 'idle', captionChars: 120, openChars: 80 }, false), '本场还没有阶段纪要');
});

test('课堂纪要空态：noop 与采音静默分别如实说明，不假装仍在整理', () => {
  assert.equal(minutesEmptyText({ state: 'noop', captionChars: 120, openChars: 0 }, true), '本段暂无新要点，继续听讲中…');
  assert.equal(minutesEmptyText({ state: 'silent', silentSeconds: 72, captionChars: 120, openChars: 0 }, true), '长时间未识别到新字幕，请检查麦克风输入');
  assert.equal(minutesEmptyText({ state: 'noop', captionChars: 0, openChars: 0 }, true), '本段暂无新要点，继续听讲中…');
});
