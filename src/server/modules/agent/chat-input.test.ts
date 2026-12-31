import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { parseChatSend } from './chat-input.ts';

const requestId = 'ebc60c5c-5f4f-4fa7-8bac-cc242ba11c36';
const providerId = 'a760b720-ed07-4a48-a673-26b5dd399597';
const file = (name: string, mime: string, data: Buffer) => ({ name, mime, data: data.toString('base64') });
const request = (attachments: unknown[] = []) => ({
  requestId, providerId, providerRevision: 1, prompt: '请查看附件', attachments,
});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

test('chat input preserves validated file bytes and fingerprints canonical send content', () => {
  const text = Buffer.from('来源一行\n第二行，前导零 001');
  const input = request([file('来源.txt', 'text/plain', text), file('示意图.png', 'image/png', png)]);
  const decoded = parseChatSend(input);
  assert.deepEqual(decoded.attachments.map(item => item.bytes), [text, png]);
  assert.equal(decoded.fingerprint, parseChatSend({ ...input, prompt: '  请查看附件 ' }).fingerprint);
  assert.notEqual(decoded.fingerprint, parseChatSend({ ...input, providerRevision: 2 }).fingerprint);
  assert.notEqual(decoded.fingerprint, parseChatSend(request([file('来源.txt', 'text/plain', Buffer.from('变化'))])).fingerprint);
});

test('chat input rejects non-UTF8, wrong MIME, invalid base64, unsafe names and oversized images', () => {
  const enormous = Buffer.from(png);
  enormous.writeUInt32BE(4097, 16);
  enormous.writeUInt32BE(crc32(enormous.subarray(12, 29)), 29);
  for (const invalid of [
    file('来源.txt', 'text/plain', Buffer.from([0xff])),
    file('示意图.png', 'image/jpeg', png),
    file('../来源.txt', 'text/plain', Buffer.from('文本')),
    file('空.txt', 'text/plain', Buffer.alloc(0)),
    { name: '来源.txt', mime: 'text/plain', data: 'A===x' },
    file('巨大.png', 'image/png', enormous),
    file('不支持.gif', 'image/gif', png),
  ]) {
    assert.throws(() => parseChatSend(request([invalid])), { name: 'ChatInputError' });
  }
});
