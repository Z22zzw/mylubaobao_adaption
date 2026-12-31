import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeetingRequestError } from './meeting-api.ts';
import { UploadQueue } from './upload-queue.ts';

test('upload queue retries the identical audio frame after a transient failure', async () => {
  const sequences: number[] = [];
  const errors: unknown[] = [];
  const queue = new UploadQueue(0, 120, async frame => {
    sequences.push(frame.sequence);
    if (sequences.length === 1) throw new Error('synthetic timeout');
  }, error => errors.push(error));
  queue.push(new ArrayBuffer(3_200), 10_000);
  await queue.settle();
  assert.deepEqual(sequences, [0, 0]);
  assert.deepEqual(errors, []);
  queue.close();
});

test('upload queue keeps retrying until the network comes back instead of ending the capture', async () => {
  let attempts = 0;
  const errors: unknown[] = [];
  const recovering: boolean[] = [];
  const queue = new UploadQueue(0, 120, async () => {
    attempts += 1;
    if (attempts < 4) throw new Error('synthetic network drop');
  }, error => errors.push(error), 60_000, state => recovering.push(state));
  queue.push(new ArrayBuffer(3_200), 10_000);
  await queue.settle();
  // 连续 3 次瞬时失败都不算结束，第 4 次成功。
  assert.equal(attempts, 4);
  assert.deepEqual(errors, []);
  assert.deepEqual(recovering, [true, false]);
  queue.close();
});

test('upload queue drops the newest frame at the backlog limit and keeps the stream alive', async () => {
  const sent: Array<{ sequence: number; discontinuity: boolean }> = [];
  const errors: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queue = new UploadQueue(0, 2, async frame => {
    sent.push({ sequence: frame.sequence, discontinuity: frame.discontinuity });
    await gate;
  }, error => errors.push(error), 10_000);
  queue.push(new ArrayBuffer(3_200), 10_000);
  queue.push(new ArrayBuffer(3_200), 10_100);
  // 第 3 帧顶到上限：丢弃，而不是把整条流判死。
  queue.push(new ArrayBuffer(3_200), 10_200);
  release();
  await queue.settle();
  assert.deepEqual(errors, []);
  assert.deepEqual(sent.map(frame => frame.sequence), [0, 1]);
  // 丢帧之后的下一帧带不连续标记，服务端据此记缺口。
  queue.push(new ArrayBuffer(3_200), 10_400);
  await queue.settle();
  assert.deepEqual(sent[2], { sequence: 2, discontinuity: true });
  queue.close();
});

test('upload queue does not retry a rejected frame or change its sequence', async () => {
  const sequences: number[] = [];
  const errors: unknown[] = [];
  const queue = new UploadQueue(7, 120, async frame => {
    sequences.push(frame.sequence);
    throw new MeetingRequestError('invalid frame', 409, 'CAPTION_FRAME_CONFLICT');
  }, error => errors.push(error));
  queue.push(new ArrayBuffer(3_200), 10_000);
  await assert.rejects(queue.settle(), { code: 'CAPTION_FRAME_CONFLICT' });
  assert.deepEqual(sequences, [7]);
  assert.equal(errors.length, 1);
  queue.close();
});

test('adaptive batching merges small caption frames on high-latency links and keeps all audio', async () => {
  const sent: Array<{ sequence: number; bytes: number; startedAt: number }> = [];
  const queue = new UploadQueue(0, 120, async frame => {
    sent.push({ sequence: frame.sequence, bytes: frame.bytes.byteLength, startedAt: frame.startedAt });
    await new Promise(resolve => setTimeout(resolve, 160));
  }, () => {}, 5_000, undefined, { concurrency: 2, adaptiveBatch: true, frameBytes: 3_200 });
  for (let index = 0; index < 14; index++) {
    queue.push(new ArrayBuffer(3_200), 10_000 + index * 100);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  await queue.settle();
  // 高 RTT 下后续帧被聚合成更大批（减少往返），但音频总字节与起始时间完全保留。
  assert.ok(sent.some(frame => frame.bytes > 3_200), `expected merged frames, got ${JSON.stringify(sent.map(f => f.bytes))}`);
  assert.equal(sent.reduce((sum, frame) => sum + frame.bytes, 0), 14 * 3_200);
  assert.deepEqual(sent.map(frame => frame.sequence), sent.map((_, index) => index));
  assert.equal(sent[0]!.startedAt, 10_000);
  queue.close();
});
