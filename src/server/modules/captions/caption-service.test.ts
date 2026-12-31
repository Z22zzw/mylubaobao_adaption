import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import type { RecordingStatus } from '../../../contracts/recording.ts';
import { registerCaptionRoutes } from './caption-routes.ts';
import type { NativeCaptionResult } from '../../adapters/asr/native-caption-adapter.ts';
import { CaptionError, createCaptionService } from './caption-service.ts';

function fixture(onFinalized?: (id: string) => void) {
  const db = new DatabaseSync(':memory:');
  const meetingId = randomUUID();
  const owner = randomUUID();
  const other = randomUUID();
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE meetings(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO meetings VALUES (?)').run(meetingId);
  let time = 10_000;
  const meeting = { id: meetingId, phase: 'running' as MeetingPhase, startedAt: 9_000 };
  const writes: Buffer[] = [];
  const openings: Array<{
    emit: (result: NativeCaptionResult) => void;
    fail: () => void;
    signal?: AbortSignal;
  }> = [];
  let resolveOpen!: () => void;
  const opened = new Promise<void>(resolve => { resolveOpen = resolve; });
  let awaitOpen = false;
  let recordingOwner: string | null = null;
  let closes = 0;
  let onFinish: (() => void) | undefined;
  const dependencies = {
    onFinalized,
    readMeeting: (id: string) => id === meetingId ? meeting : null,
    recordingStatus: (id: string, actor: string): RecordingStatus => ({
      meetingId: id, phase: meeting.phase, status: recordingOwner ? 'recording' : 'idle',
      owned: actor === recordingOwner, generation: recordingOwner ? 1 : null, leaseUntil: null,
      nextSequence: 0, savedMs: 0, serverTime: time,
    }),
    now: () => time,
    async openNative(emit: (result: NativeCaptionResult) => void, onError: (error: Error) => void, signal?: AbortSignal) {
      openings.push({ emit, fail: () => onError(new Error('native process details')), signal });
      if (awaitOpen) {
        awaitOpen = false;
        if (!signal) await opened;
        else {
          let abort!: () => void;
          const aborted = new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
          });
          try { await Promise.race([opened, aborted]); }
          finally { signal.removeEventListener('abort', abort); }
        }
      }
      return {
        async write(bytes: Uint8Array) { writes.push(Buffer.from(bytes)); },
        async finish() { onFinish?.(); },
        close() { closes++; },
      };
    },
  };
  const configured = { ...dependencies, recognizer: () => ({
    source: 'native' as const, open: dependencies.openNative,
  }) };
  const captions = createCaptionService(db, configured);
  return {
    captions, dependencies: configured, db, meeting, meetingId, owner, other, writes, openings,
    setTime: (now: number) => { time = now; },
    setRecordingOwner: (id: string) => { recordingOwner = id; },
    deferOpen: () => { awaitOpen = true; },
    resolveOpen,
    setFinish: (callback: () => void) => { onFinish = callback; },
    closes: () => closes,
  };
}

const pcm = Buffer.alloc(3_200, 1);
const result = (text: string, startMs: number, endMs: number, final = true) => ({ text, startMs, endMs, final });
const errorCode = (code: string) => (error: unknown) => error instanceof CaptionError && error.code === code;

test('surfaces the vendor-declared stable prefix on the live partial', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    const live = f.openings[0];
    live.emit({ text: '明天上午十点', startMs: 0, endMs: 0, final: false, stablePrefixLen: 4, sentenceId: 1 });
    const partial = f.captions.status(f.meetingId).partial;
    assert.equal(partial?.text, '明天上午十点');
    // 前 4 字「明天上午」已被识别器锁定，前端据此区分黑字与灰字。
    assert.equal(partial?.stablePrefixLen, 4);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('rebuilds the overwrite state when the vendor sentence id changes', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    const live = f.openings[0];
    live.emit({ text: '第一句话', startMs: 0, endMs: 0, final: false, stablePrefixLen: 3, sentenceId: 1 });
    assert.equal(f.captions.status(f.meetingId).partial?.stablePrefixLen, 3);
    // 换句：厂商句号变了，上一句的稳定前缀不能被继承，否则新句一上来就锁死。
    live.emit({ text: '另一句', startMs: 2_000, endMs: 2_000, final: false, stablePrefixLen: 0, sentenceId: 2 });
    assert.equal(f.captions.status(f.meetingId).partial?.text, '另一句');
    assert.equal(f.captions.status(f.meetingId).partial?.stablePrefixLen, 0);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('drops the overwrite state once a sentence is finalized', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    const live = f.openings[0];
    live.emit({ text: '草稿内容', startMs: 0, endMs: 0, final: false, stablePrefixLen: 2, sentenceId: 1 });
    live.emit({ text: '定稿内容。', startMs: 0, endMs: 100, final: true, sentenceId: 1 });
    const state = f.captions.status(f.meetingId);
    assert.equal(state.partial, null);
    assert.equal(state.final?.text, '定稿内容。');
    // 定稿段不带稳定前缀字段（已不可覆写，无需前端区分灰黑）。
    assert.equal(state.final?.stablePrefixLen, undefined);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('the indexed minutes source includes a boundary-touching final once and excludes partial captions', async () => {
  const seen: string[] = [];
  const f = fixture(id => seen.push(id));
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm);
    const { emit } = f.openings[0];
    emit(result('第一段定稿', 0, 100));
    emit(result('第二段临时', 100, 190, false));
    const first = f.captions.readFinalized(f.meetingId, 0, 1).segments;
    assert.equal(first.length, 1);
    assert.equal(first[0].text, '第一段定稿');
    assert.deepEqual(f.captions.readFinalized(f.meetingId, first[0].endMs, 5).segments, []);
    emit(result('第二段定稿', 100, 200));
    assert.deepEqual(f.captions.readFinalized(f.meetingId, first[0].endMs, 5).segments.map(segment => segment.text), ['第二段定稿']);
    assert.deepEqual(seen, [f.meetingId, f.meetingId]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('publishes the recognizer final verbatim to the live state and transcript', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    const { emit } = f.openings[0];
    emit(result('还未识别清楚', 0, 80, false));
    assert.equal(f.captions.status(f.meetingId).partial?.text, '还未识别清楚');
    assert.equal(f.captions.transcript(f.meetingId)?.segments.length ?? 0, 0);
    f.setFinish(() => emit(result('鲁班论谈组参加鲁班论谈。', 0, 100)));
    const stopped = await f.captions.stop(f.meetingId, f.owner, start.sessionId);
    assert.equal(stopped.final?.text, '鲁班论谈组参加鲁班论谈。');
    assert.equal(stopped.partial, null);
    assert.deepEqual(f.captions.transcript(f.meetingId)?.segments, [stopped.final]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('reserves audio ownership before native startup and shares the window already recording', async () => {
  const f = fixture();
  try {
    f.setRecordingOwner(f.other);
    await assert.rejects(f.captions.start(f.meetingId, f.owner), errorCode('CAPTION_OWNER'));
    f.setRecordingOwner(f.owner);
    f.deferOpen();
    const starting = f.captions.start(f.meetingId, f.owner);
    assert.equal(f.captions.status(f.meetingId, f.owner).status, 'starting');
    assert.equal(f.captions.status(f.meetingId, f.other).sessionId, null);
    assert.throws(() => f.captions.assertAudioOwner(f.meetingId, f.other), errorCode('CAPTION_OWNER'));
    f.captions.assertAudioOwner(f.meetingId, f.owner);
    await assert.rejects(f.captions.start(f.meetingId, f.other), errorCode('CAPTION_OWNER'));
    f.resolveOpen();
    assert.equal((await starting).status, 'active');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('reports an in-place recognizer reconnect instead of ending the session', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    f.openings[0].fail();
    const healing = f.captions.status(f.meetingId, f.owner);
    // 会话仍在、控制权仍在，只是识别器在后台重建；界面据此显示「正在重连」而不是报错。
    assert.equal(healing.status, 'active');
    assert.equal(healing.owned, true);
    assert.match(healing.error ?? '', /正在自动重连/);
    // 重建期间仍然收音频，时间轴继续走。
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('takes the caption session back from a stuck window without waiting for the lease', async () => {
  const f = fixture();
  try {
    const stuck = await f.captions.start(f.meetingId, f.owner);
    assert.ok(stuck.sessionId);
    await f.captions.append(f.meetingId, f.owner, stuck.sessionId, 0, 10_000, pcm);
    await assert.rejects(f.captions.start(f.meetingId, f.other), errorCode('CAPTION_OWNER'));

    // 接管：旧会话按中断收尾、识别器关闭，状态不再属于任何窗口。
    const released = await f.captions.takeover(f.meetingId, f.other);
    assert.equal(released.status, 'error');
    assert.equal(released.owned, false);
    assert.equal(f.closes(), 1);
    assert.equal(f.captions.status(f.meetingId, f.owner).status, 'error');

    // 接管方随后正常开启，旧会话的分片被拒。
    const reopened = await f.captions.start(f.meetingId, f.other);
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.owned, true);
    await assert.rejects(
      f.captions.append(f.meetingId, f.owner, stuck.sessionId, 1, 10_100, pcm), errorCode('CAPTION_SESSION'));
    await f.captions.append(f.meetingId, f.other, reopened.sessionId!, 0, 10_100, pcm);

    // 自己点接管不打断自己。
    const same = await f.captions.takeover(f.meetingId, f.other);
    assert.equal(same.status, 'active');
    assert.equal(same.owned, true);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('retries an identical frame without repeating recognition, finalizes on pause, and maps a new session to the same meeting timeline', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await Promise.all([
      f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm),
      f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm),
    ]);
    assert.equal(f.writes.length, 1);
    const first = f.openings[0];
    first.emit(result('半句话', 0, 80, false));
    assert.equal(f.captions.status(f.meetingId).partial?.text, '半句话');
    first.emit(result('第一句话', 0, 100, false));
    assert.equal(f.captions.status(f.meetingId).partial?.text, '第一句话');
    assert.equal(f.captions.status(f.meetingId).final, null);
    assert.equal(f.captions.transcript(f.meetingId)?.segments.length ?? 0, 0);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    assert.equal(f.writes.length, 1);
    await assert.rejects(f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, Buffer.alloc(3_200)), errorCode('CAPTION_FRAME_CONFLICT'));
    f.setFinish(() => first.emit(result('第一句话。', 0, 100)));
    const ending = f.captions.finishMeeting(f.meetingId);
    f.meeting.phase = 'paused';
    await assert.rejects(f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm), errorCode('CAPTION_SESSION'));
    await ending;
    first.emit(result('迟到内容', 0, 100, false));
    assert.equal(f.captions.status(f.meetingId).partial, null);
    assert.equal(f.captions.status(f.meetingId).final?.text, '第一句话。');
    f.meeting.phase = 'running';
    f.setTime(12_000);
    const resumed = await f.captions.start(f.meetingId, f.owner);
    assert.ok(resumed.sessionId && resumed.sessionId !== start.sessionId);
    await f.captions.append(f.meetingId, f.owner, resumed.sessionId, 0, 12_000, pcm);
    f.openings[1].emit(result('第二句话。', 0, 100));
    f.openings[1].emit(result('不应覆盖定稿', 0, 100, false));
    f.setFinish(() => {});
    await f.captions.stop(f.meetingId, f.owner, resumed.sessionId);
    const transcript = f.captions.transcript(f.meetingId);
    assert.deepEqual(transcript?.segments.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })), [
      { startMs: 1000, endMs: 1100, text: '第一句话。' },
      { startMs: 3000, endMs: 3100, text: '第二句话。' },
    ]);
    assert.equal(transcript?.incomplete, true, 'server fallback cannot verify the browser tail');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('native failure self-heals in place and drops late results from the dead recognizer', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    f.openings[0].emit(result('已定稿', 0, 50));
    f.openings[0].emit(result('仅临时', 50, 100, false));
    f.openings[0].fail();
    // 识别器断开不再判死整场：会话保留、中间结果清空，旧识别器的迟到事件直接丢弃。
    assert.equal(f.captions.status(f.meetingId).status, 'active');
    assert.equal(f.captions.status(f.meetingId).partial, null);
    f.openings[0].emit(result('迟到定稿', 50, 100));
    assert.equal(f.closes(), 1);
    // 后台退避重建：300ms 后自动再开一个识别器，同一会话继续可用。
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(f.openings.length, 2);
    assert.equal(f.captions.status(f.meetingId, f.owner).status, 'active');
    // 续接后的句子按重建原点换算回会议时间：不前移、不回退。
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm);
    f.openings[1].emit(result('续接定稿', 100, 150));
    const live = f.captions.transcript(f.meetingId);
    assert.deepEqual(live?.segments.map(segment => segment.text), ['已定稿', '续接定稿']);
    assert.deepEqual(live?.segments.map(segment => segment.startMs), [1_000, 1_200]);
    const reopened = createCaptionService(f.db, f.dependencies);
    assert.deepEqual(reopened.transcript(f.meetingId)?.segments.map(segment => segment.text), ['已定稿', '续接定稿']);
    assert.equal(reopened.transcript(f.meetingId)?.incomplete, true);
    // 会话自愈后仍活着，要先把会话收掉再删会议，否则 shutdown 的落盘会撞外键。
    await f.captions.stop(f.meetingId, f.owner, start.sessionId, true);
    f.db.prepare('DELETE FROM meetings WHERE id=?').run(f.meetingId);
    assert.equal(reopened.transcript(f.meetingId), undefined);
    reopened.shutdown();
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('识别器重建后，续接句子的时间轴只加一次重建原点，不出现双倍偏移', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm);
    f.openings[0].emit(result('重建前', 0, 150));
    f.openings[0].fail();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(f.openings.length, 2);
    // 重建原点 = 已送入音频 200ms；新识别器续接 100ms 帧，本句相对新识别器 0..150ms。
    f.setTime(10_200);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 2, 10_200, pcm);
    f.openings[1].emit(result('重建后', 0, 150));
    const segments = f.captions.transcript(f.meetingId)?.segments ?? [];
    assert.deepEqual(segments.map(segment => segment.text), ['重建前', '重建后']);
    // 会议时间 = base(1000) + 重建原点(200) + 新识别器相对时间(0)。
    assert.deepEqual(segments.map(segment => segment.startMs), [1_000, 1_200]);
    // 旧实现把重建原点同时加进起点与终点，跨度会被拉长到 200ms 以上。
    assert.equal(segments[1]!.endMs, 1_350);
    assert.ok(segments[1]!.endMs - segments[1]!.startMs <= 200, '跨度不应被双倍偏移拉长');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('routes accept only owner and valid bounded PCM frames', async () => {
  const f = fixture();
  const app = Fastify();
  registerCaptionRoutes(app, f.captions);
  const base = '/api/meetings/' + f.meetingId + '/captions';
  try {
    const start = await app.inject({ method: 'POST', url: base + '/start', payload: { ownerId: f.owner } });
    assert.equal(start.statusCode, 200, start.body);
    const sessionId = start.json().sessionId;
    const frame = (owner: string, payload: Buffer) => app.inject({
      method: 'PUT', url: base + '/frames/0', payload, headers: {
        'content-type': 'application/octet-stream', 'x-caption-owner': owner,
        'x-caption-session': sessionId, 'x-caption-started-at': '10000',
      },
    });
    assert.equal((await frame(f.other, pcm)).statusCode, 409);
    assert.equal((await frame(f.owner, Buffer.alloc(3))).statusCode, 400);
    assert.equal((await frame(f.owner, Buffer.alloc(32_002))).statusCode, 413);
    assert.equal((await frame(f.owner, pcm)).statusCode, 200);
    assert.equal((await frame(f.owner, pcm)).statusCode, 200);
    assert.equal(f.writes.length, 1);
    assert.equal((await app.inject(base)).json().sessionId, null);
    const stopped = await app.inject({ method: 'POST', url: base + '/stop', payload: { ownerId: f.owner, sessionId } });
    assert.equal(stopped.statusCode, 200);
    assert.equal(stopped.json().status, 'stopped');
  } finally {
    await app.close();
    f.captions.shutdown();
    f.db.close();
  }
});

test('an explicit short PCM gap keeps later subtitle times and marks the transcript incomplete', async () => {
  const f = fixture();
  const app = Fastify();
  registerCaptionRoutes(app, f.captions);
  const base = '/api/meetings/' + f.meetingId + '/captions';
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    const frame = (sequence: number, startedAt: number, discontinuity?: string) => app.inject({
      method: 'PUT', url: base + '/frames/' + sequence, payload: pcm,
      headers: {
        'content-type': 'application/octet-stream', 'x-caption-owner': f.owner,
        'x-caption-session': start.sessionId!, 'x-caption-started-at': String(startedAt),
        ...(discontinuity === undefined ? {} : { 'x-caption-discontinuity': discontinuity }),
      },
    });

    assert.equal((await frame(0, 10_000, '1')).json().code, 'CAPTION_TIMELINE');
    assert.equal((await frame(0, 10_000)).statusCode, 200);
    const { emit } = f.openings[0];
    emit(result('断流前', 0, 100, false));
    f.setTime(16_000);
    assert.equal((await frame(1, 14_000)).json().code, 'CAPTION_TIMELINE');
    assert.equal((await frame(1, 14_000, 'true')).statusCode, 400);
    // 缺口上限已放宽到 120s（断网接回来要能续上），这里只保留「时间倒退必须拒绝」。
    assert.equal((await frame(1, 10_090, '1')).json().code, 'CAPTION_TIMELINE');
    assert.deepEqual(f.writes, [pcm]);

    const gapFrames = await Promise.all([frame(1, 14_000, '1'), frame(1, 14_000, '1')]);
    for (const response of gapFrames) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().sessionId, start.sessionId);
    }
    assert.equal((await frame(1, 14_000)).json().code, 'CAPTION_FRAME_CONFLICT');
    assert.deepEqual(f.writes, [pcm, Buffer.alloc(64_000), Buffer.alloc(60_800), pcm]);
    assert.equal(f.openings.length, 1);
    assert.equal(f.captions.readFinalized(f.meetingId, 0, 10).incomplete, true);

    emit(result('断流前', 0, 300));
    emit(result('无声占位不应产生文字', 500, 1_000));
    emit(result('断流后', 3_900, 4_100));
    assert.equal((await frame(2, 14_100)).statusCode, 200);
    assert.equal((await frame(3, 14_450, '1')).statusCode, 200);
    emit(result('跨过短暂停顿的完整文字', 4_100, 4_550));
    const stopped = await f.captions.stop(f.meetingId, f.owner, start.sessionId);
    assert.equal(stopped.status, 'stopped');
    const transcript = f.captions.transcript(f.meetingId);
    assert.equal(transcript?.incomplete, true);
    assert.deepEqual(transcript?.segments.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })), [
      { startMs: 1_000, endMs: 1_100, text: '断流前' },
      { startMs: 5_000, endMs: 5_100, text: '断流后' },
      { startMs: 5_100, endMs: 5_550, text: '跨过短暂停顿的完整文字' },
    ]);
  } finally {
    await app.close();
    f.captions.shutdown();
    f.db.close();
  }
});

test('an explicitly delayed first PCM frame marks an initial gap without native padding', async () => {
  const f = fixture();
  try {
    const { sessionId } = await f.captions.start(f.meetingId, f.owner);
    assert.ok(sessionId);
    f.setTime(16_000);
    await assert.rejects(f.captions.append(f.meetingId, f.owner, sessionId, 0, 10_003, pcm, true), errorCode('CAPTION_TIMELINE'));
    await assert.rejects(f.captions.append(f.meetingId, f.owner, sessionId, 0, 18_001, pcm, true), errorCode('CAPTION_TIMELINE'));
    assert.equal(f.captions.readFinalized(f.meetingId, 0, 10).incomplete, false);
    assert.equal((await f.captions.append(f.meetingId, f.owner, sessionId, 0, 16_000, pcm, true)).sessionId, sessionId);
    await f.captions.append(f.meetingId, f.owner, sessionId, 0, 16_000, pcm, true);
    await assert.rejects(f.captions.append(f.meetingId, f.owner, sessionId, 0, 16_000, pcm), errorCode('CAPTION_FRAME_CONFLICT'));
    assert.deepEqual(f.writes, [pcm]);
    f.openings[0].emit(result('采音恢复', 0, 100));
    await f.captions.stop(f.meetingId, f.owner, sessionId);
    const transcript = f.captions.transcript(f.meetingId);
    assert.equal(transcript?.incomplete, true);
    assert.deepEqual(transcript?.segments.map(({ startMs, endMs }) => [startMs, endMs]), [[7_000, 7_100]]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('polling cannot renew the capture lease and a restart reports unfinalized sessions as incomplete', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    f.setTime(69_500);
    assert.equal(f.captions.status(f.meetingId, f.owner).status, 'active');
    // 租约 60s：短暂断网、换屏造成的几十秒空窗由容错吃掉，不能判死。
    f.setTime(70_001);
    assert.equal(f.captions.status(f.meetingId, f.owner).status, 'error');
    assert.equal(f.closes(), 1);
    assert.deepEqual(f.captions.transcript(f.meetingId), { segments: [], incomplete: true });
    assert.doesNotThrow(() => f.captions.assertAudioOwner(f.meetingId, f.other));
    const resumed = await f.captions.start(f.meetingId, f.other);
    assert.ok(resumed.sessionId && resumed.sessionId !== start.sessionId);
    await assert.rejects(f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 25_001, pcm), errorCode('CAPTION_SESSION'));

    const restarted = createCaptionService(f.db, f.dependencies);
    assert.deepEqual(restarted.transcript(f.meetingId), { segments: [], incomplete: true });
    assert.equal(restarted.status(f.meetingId, f.other).status, 'error');
    restarted.shutdown();
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('interrupted stop finalizes accepted audio but records an incomplete transcript', async () => {
  const f = fixture();
  try {
    const start = await f.captions.start(f.meetingId, f.owner);
    assert.ok(start.sessionId);
    await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
    f.setFinish(() => f.openings[0].emit(result('已接收的尾句', 0, 100)));
    const stopped = await f.captions.stop(f.meetingId, f.owner, start.sessionId, true);
    assert.equal(stopped.status, 'error');
    const repeated = await f.captions.stop(f.meetingId, f.owner, start.sessionId, true);
    assert.equal(repeated.revision, stopped.revision);
    assert.deepEqual(f.captions.transcript(f.meetingId)?.segments.map(segment => segment.text), ['已接收的尾句']);
    assert.equal(f.captions.transcript(f.meetingId)?.incomplete, true);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('canceling native startup releases the window immediately and does not mark the transcript incomplete', async () => {
  const f = fixture();
  try {
    f.deferOpen();
    const starting = f.captions.start(f.meetingId, f.owner);
    const failedStart = assert.rejects(starting, errorCode('CAPTION_SESSION'));
    await Promise.resolve();
    const opening = f.openings[0];
    assert.ok(opening.signal);
    const pending = f.captions.status(f.meetingId, f.owner);
    assert.ok(pending.sessionId);
    const canceled = await f.captions.stop(f.meetingId, f.owner, pending.sessionId);
    assert.equal(opening.signal.aborted, true);
    assert.equal(canceled.status, 'stopped');
    assert.deepEqual(f.captions.transcript(f.meetingId), { segments: [], incomplete: false });

    const restarted = await f.captions.start(f.meetingId, f.owner);
    assert.equal(restarted.status, 'active');
    assert.notEqual(restarted.sessionId, pending.sessionId);
    await failedStart;
  } finally {
    f.resolveOpen();
    f.captions.shutdown();
    f.db.close();
  }
});

test('server fallback during startup aborts native open and leaves an incomplete transcript', async () => {
  const f = fixture();
  try {
    f.deferOpen();
    const starting = f.captions.start(f.meetingId, f.owner);
    const failedStart = assert.rejects(starting, errorCode('CAPTION_SESSION'));
    await Promise.resolve();
    const opening = f.openings[0];
    assert.ok(opening.signal);
    f.meeting.phase = 'paused';
    await f.captions.finishMeeting(f.meetingId);
    assert.equal(opening.signal.aborted, true);
    assert.equal(f.captions.status(f.meetingId).status, 'error');
    assert.deepEqual(f.captions.transcript(f.meetingId), { segments: [], incomplete: true });
    await failedStart;
  } finally {
    f.resolveOpen();
    f.captions.shutdown();
    f.db.close();
  }
});
