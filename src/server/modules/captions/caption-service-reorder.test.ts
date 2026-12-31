import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import type { RecordingStatus } from '../../../contracts/recording.ts';
import { CaptionError, createCaptionService } from './caption-service.ts';

function fixture() {
  const db = new DatabaseSync(':memory:');
  const meetingId = randomUUID();
  const owner = randomUUID();
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE meetings(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO meetings VALUES (?)').run(meetingId);
  const meeting = { id: meetingId, phase: 'running' as MeetingPhase, startedAt: 9_000 };
  const writes: Buffer[] = [];
  let time = 10_000;
  const dependencies = {
    readMeeting: (id: string) => id === meetingId ? meeting : null,
    recordingStatus: (id: string): RecordingStatus => ({
      meetingId: id, phase: meeting.phase, status: 'idle', owned: false, generation: null,
      leaseUntil: null, nextSequence: 0, savedMs: 0, serverTime: time,
    }),
    now: () => time,
    recognizer: () => ({
      source: 'native' as const,
      open: async () => ({
        async write(bytes: Uint8Array) { writes.push(Buffer.from(bytes)); },
        async finish() {},
        close() {},
      }),
    }),
  };
  const captions = createCaptionService(db, dependencies);
  return {
    captions, db, meetingId, owner, writes, meeting,
    setTime: (now: number) => { time = now; },
  };
}

const pcm = (bytes: number, fill = 1) => Buffer.alloc(bytes, fill);
const errorCode = (code: string) => (error: unknown) => error instanceof CaptionError && error.code === code;

test('聚合后的长帧（200ms/6400B）按原样写入识别器', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    const batch = pcm(6_400);
    const state = await f.captions.append(f.meetingId, f.owner, start.sessionId!, 0, 10_000, batch);
    assert.equal(state.status, 'active');
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0]!.byteLength, 6_400);
    // 帧时长按字节换算：下一帧时间轴接在 200ms 之后。
    await f.captions.append(f.meetingId, f.owner, start.sessionId!, 1, 10_200, pcm(6_400, 2));
    assert.equal(f.writes.length, 2);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('并发上传乱序到达时按序号重排后写入识别器', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    const sessionId = start.sessionId!;
    // 帧 1、2 先到，帧 0 后到：三帧并发在途。
    const second = f.captions.append(f.meetingId, f.owner, sessionId, 1, 10_200, pcm(6_400, 2));
    const third = f.captions.append(f.meetingId, f.owner, sessionId, 2, 10_400, pcm(6_400, 3));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.writes.length, 0, '缺口未补齐前不应写入识别器');
    const first = f.captions.append(f.meetingId, f.owner, sessionId, 0, 10_000, pcm(6_400, 1));
    const [a, b, c] = await Promise.all([first, second, third]);
    assert.equal(a.status, 'active');
    assert.equal(b.status, 'active');
    assert.equal(c.status, 'active');
    assert.deepEqual(f.writes.map(w => w[0]), [1, 2, 3]);
    // 已处理帧的重复重试按幂等返回。
    const retry = await f.captions.append(f.meetingId, f.owner, sessionId, 1, 10_200, pcm(6_400, 2));
    assert.equal(retry.status, 'active');
    assert.equal(f.writes.length, 3);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('等待中的乱序帧在重复请求时复用同一个结果，参数变化报冲突', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    const sessionId = start.sessionId!;
    const pending = f.captions.append(f.meetingId, f.owner, sessionId, 1, 10_200, pcm(6_400, 2));
    const duplicate = f.captions.append(f.meetingId, f.owner, sessionId, 1, 10_200, pcm(6_400, 2));
    await assert.rejects(
      f.captions.append(f.meetingId, f.owner, sessionId, 1, 10_200, pcm(6_400, 9)),
      errorCode('CAPTION_FRAME_CONFLICT'),
    );
    const first = f.captions.append(f.meetingId, f.owner, sessionId, 0, 10_000, pcm(6_400, 1));
    const [a, b] = await Promise.all([pending, duplicate]);
    assert.equal(a.status, 'active');
    assert.equal(b.status, 'active');
    await first;
    assert.deepEqual(f.writes.map(w => w[0]), [1, 2]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('超出乱序窗口的分段仍按顺序错误拒绝', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    await assert.rejects(
      f.captions.append(f.meetingId, f.owner, start.sessionId!, 17, 10_000, pcm(6_400)),
      errorCode('CAPTION_SEQUENCE'),
    );
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('停止会话时挂起的乱序帧以会话失效结束，不留下悬空请求', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    const pending = f.captions.append(f.meetingId, f.owner, start.sessionId!, 1, 10_200, pcm(6_400, 2));
    pending.catch(() => {});
    await f.captions.stop(f.meetingId, f.owner, start.sessionId!, false);
    await assert.rejects(pending, errorCode('CAPTION_SESSION'));
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});
