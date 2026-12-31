import assert from 'node:assert/strict';
import { test } from 'node:test';
import { participantCourseKind } from './assets.ts';

test('手机端课件类型映射不让 H5/PPT/音频回退成图片', () => {
  for (const kind of ['image', 'pdf', 'word', 'text', 'video'] as const) {
    assert.equal(participantCourseKind(kind), kind);
  }
  for (const kind of ['ppt', 'audio', 'html'] as const) {
    assert.equal(participantCourseKind(kind), null);
  }
});
