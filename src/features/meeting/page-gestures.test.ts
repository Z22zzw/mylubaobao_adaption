import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveClickZone, resolveSwipe } from './page-gestures.ts';

test('swipe follows the dominant axis and turns forward on upward or leftward movement', () => {
  assert.equal(resolveSwipe(-120, 8), 'next');
  assert.equal(resolveSwipe(120, -8), 'previous');
  assert.equal(resolveSwipe(6, -120), 'next');
  assert.equal(resolveSwipe(-6, 120), 'previous');
});

test('swipe ignores movement below the threshold so taps stay taps', () => {
  assert.equal(resolveSwipe(12, 9), null);
  assert.equal(resolveSwipe(-39, 0), null);
  assert.equal(resolveSwipe(0, 39), null);
  assert.equal(resolveSwipe(-40, 0), 'next');
});

test('swipe resolves diagonal movement by its larger component', () => {
  assert.equal(resolveSwipe(-60, 40), 'next');
  assert.equal(resolveSwipe(60, -40), 'previous');
  assert.equal(resolveSwipe(40, -60), 'next');
  assert.equal(resolveSwipe(-40, 60), 'previous');
});

test('click zone turns back only inside the left band', () => {
  assert.equal(resolveClickZone(0, 1000), 'previous');
  assert.equal(resolveClickZone(299, 1000), 'previous');
  assert.equal(resolveClickZone(300, 1000), 'next');
  assert.equal(resolveClickZone(880, 1000), 'next');
});

test('click zone treats a zero-width container as forward instead of dividing by zero', () => {
  assert.equal(resolveClickZone(0, 0), 'next');
});
