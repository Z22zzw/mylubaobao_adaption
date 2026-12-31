import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingBatch } from './recording-batch.ts';

test('reassembles short shared input frames into exact WAV segments and flushes the tail', () => {
  const sent: { bytes: ArrayBuffer; at: number }[] = [];
  const batch = new RecordingBatch((bytes, at) => sent.push({ bytes, at }));
  const input = Uint8Array.from({ length: 34_240 }, (_, index) => index % 251);
  for (let offset = 0; offset < input.length; offset += 3_200) {
    batch.push(input.slice(offset, offset + 3_200).buffer, 1_000 + offset / 32);
  }
  assert.deepEqual(sent.map(frame => [frame.bytes.byteLength, frame.at]), [[32_000, 1_000]]);
  batch.flush();
  batch.flush();
  assert.deepEqual(sent.map(frame => [frame.bytes.byteLength, frame.at]), [[32_000, 1_000], [2_240, 2_000]]);
  assert.deepEqual(Buffer.concat(sent.map(frame => Buffer.from(frame.bytes))), Buffer.from(input));
});

test('does not merge PCM across a time gap', () => {
  const sent: number[][] = [];
  const batch = new RecordingBatch((bytes, at) => sent.push([bytes.byteLength, at]));
  batch.push(new ArrayBuffer(3_200), 1_000);
  batch.push(new ArrayBuffer(3_200), 1_600);
  batch.flush();
  assert.deepEqual(sent, [[3_200, 1_000], [3_200, 1_600]]);
});
