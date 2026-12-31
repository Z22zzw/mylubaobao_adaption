import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { renderJoinQr } from './join-qr.ts';

test('renders a version 4 QR with a quiet zone without embedding the invitation as markup', () => {
  const first = 'http://192.168.100.100:65535/#012345678901234567890123';
  const second = 'http://192.168.100.100:65535/#abcdefghijklmnopqrstuvwx';
  const image = renderJoinQr(first);
  assert.match(image, /^<svg [^>]+viewBox="0 0 41 41"/);
  assert.match(image, /<path d="M[0-9 ]/);
  assert.ok(!image.includes(first));
  assert.notEqual(image, renderJoinQr(second));
  assert.throws(() => renderJoinQr('x'.repeat(332)));
});

test('renders an HTTPS invitation with a long hostname without exposing its token as markup', () => {
  const invitation = 'https://' + 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.example/#012345678901234567890123';
  const image = renderJoinQr(invitation);
  assert.match(image, /^<svg [^>]+viewBox="0 0 61 61"/);
  assert.ok(!image.includes(invitation));
});

test('version 12 interleaves six short and two long blocks for an HTTPS invitation', () => {
  const host = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(20), 'example'].join('.');
  const image = renderJoinQr(`https://${host}/#012345678901234567890123`);
  assert.match(image, /viewBox="0 0 73 73"/);
  const path = /<path d="([^"]+)"/.exec(image)?.[1] ?? '';
  // Reference matrix from Python qrcode 8.2 using byte mode, error correction M and mask 0.
  assert.equal(createHash('sha256').update(path).digest('hex'), 'ce4429f1a93e30830e2c9a162e9ee9d13c8d36b765b799b1678bae876e58f1f9');
});
