import assert from 'node:assert/strict';
import test from 'node:test';
import { pageLinks } from './router.ts';

test('sidebar order and destinations stay fixed', () => {
  assert.deepEqual(pageLinks.map(link => link.href), ['#/stage', '#/admin', '#/archive']);
  assert.deepEqual(pageLinks.map(link => link.label), ['讲台', '控台', '档案库']);
});
