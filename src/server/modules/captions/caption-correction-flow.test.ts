import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import type { RecordingStatus } from '../../../contracts/recording.ts';
import type { NativeCaptionResult } from '../../adapters/asr/native-caption-adapter.ts';
import { createCaptionCorrector, type CaptionCorrector } from './caption-correction.ts';
import { createCaptionService } from './caption-service.ts';

/** 极简字幕服务夹层：只覆盖「定稿 → 落库 → 异步回填」这条被改动的主干。 */
function fixture(options: { corrector?: CaptionCorrector; legacyTable?: boolean } = {}) {
  const db = new DatabaseSync(':memory:');
  const meetingId = randomUUID();
  const owner = randomUUID();
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE meetings(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO meetings VALUES (?)').run(meetingId);
  if (options.legacyTable) {
    // 模拟加列之前就存在的老库：5 列，没有 corrected_text / correction_note。
    db.exec(`CREATE TABLE meeting_caption_transcripts (
      meeting_id TEXT PRIMARY KEY, status TEXT NOT NULL, incomplete INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE meeting_caption_segments (
      id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE (meeting_id, start_ms))`);
  }
  const time = 10_000;
  const meeting = { id: meetingId, phase: 'running' as MeetingPhase, startedAt: 9_000 };
  const finalizations: string[] = [];
  const openings: Array<{ emit: (result: NativeCaptionResult) => void }> = [];
  const configured = {
    readMeeting: (id: string) => id === meetingId ? meeting : null,
    recordingStatus: (id: string): RecordingStatus => ({
      meetingId: id, phase: meeting.phase, status: 'recording' as const, owned: true,
      generation: 1, leaseUntil: null, nextSequence: 0, savedMs: 0, serverTime: time,
    }),
    now: () => time,
    onFinalized: (id: string) => finalizations.push(id),
    corrector: options.corrector,
    recognizer: () => ({
      source: 'native' as const,
      async open(emit: (result: NativeCaptionResult) => void) {
        openings.push({ emit });
        return { async write() {}, async finish() {}, close() {} };
      },
    }),
  };
  const captions = createCaptionService(db, configured);
  return {
    captions, db, meetingId, owner, finalizations, openings,
    row: (id: string) => db.prepare('SELECT text, corrected_text, correction_note FROM meeting_caption_segments WHERE id = ?').get(id) as
      { text: string; corrected_text: string | null; correction_note: string | null } | undefined,
    segmentId: () => (db.prepare('SELECT id FROM meeting_caption_segments LIMIT 1').get() as { id: string } | undefined)?.id,
  };
}

const pcm = Buffer.alloc(3_200, 1);
const result = (text: string, startMs: number, endMs: number, final = true) => ({ text, startMs, endMs, final });
/** 让出若干个宏任务，等异步回填落库。 */
const settle = (ms = 20) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function speak(f: ReturnType<typeof fixture>, text: string, startMs: number, endMs: number) {
  const start = await f.captions.start(f.meetingId, f.owner);
  assert.ok(start.sessionId, '字幕会话应已建立');
  await f.captions.append(f.meetingId, f.owner, start.sessionId, 0, 10_000, pcm);
  await f.captions.append(f.meetingId, f.owner, start.sessionId, 1, 10_100, pcm);
  f.openings[0].emit(result(text, startMs, endMs));
}

test('定稿先落原文，纠错结果异步回填到 corrected_text', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const f = fixture({ corrector });
  try {
    await speak(f, '明天开副盘会', 0, 200);
    const id = f.segmentId()!;
    // 同步路径：原文必须已经落库，纠错还没跑完。
    assert.equal(f.row(id)?.text, '明天开副盘会');
    await settle();
    const row = f.row(id)!;
    assert.equal(row.text, '明天开副盘会', '原文列不能被改写，逐字稿要可回溯');
    assert.equal(row.corrected_text, '明天开复盘会');
    assert.ok(row.correction_note?.includes('已修正'));
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('逐字稿读取口径返回纠错后版本', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const f = fixture({ corrector });
  try {
    await speak(f, '明天开副盘会', 0, 200);
    await settle();
    const transcript = f.captions.readFinalized(f.meetingId, 0, 50).segments;
    assert.equal(transcript.map(segment => segment.text).join(''), '明天开复盘会');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('回填后再次通知前端，让字幕从原文刷新为纠错版', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const f = fixture({ corrector });
  try {
    await speak(f, '明天开副盘会', 0, 200);
    await settle();
    // 两次：一次原文落库、一次纠错回填。
    assert.deepEqual(f.finalizations, [f.meetingId, f.meetingId]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('无需纠错时不产生第二次通知，也不写 corrected_text', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const f = fixture({ corrector });
  try {
    await speak(f, '明天上午十点开会', 0, 200);
    await settle();
    const id = f.segmentId()!;
    assert.equal(f.row(id)?.corrected_text, null);
    assert.deepEqual(f.finalizations, [f.meetingId]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('纠错器抛错时保留原文，不影响已定稿内容', async () => {
  const corrector: CaptionCorrector = {
    correct: async () => { throw new Error('模型不可用'); },
    stats: () => ({ attempts: 0, rules: 0, semantic: 0, rejected: 0, timeout: 0, error: 0, dropped: 0, changed: 0, rejectedByReason: {} }),
  };
  const f = fixture({ corrector });
  try {
    await speak(f, '明天开副盘会', 0, 200);
    await settle();
    const id = f.segmentId()!;
    assert.equal(f.row(id)?.text, '明天开副盘会');
    assert.equal(f.row(id)?.corrected_text, null);
    assert.equal(f.captions.readFinalized(f.meetingId, 0, 50).segments[0].text, '明天开副盘会');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('老库（无 corrected_text 列）启动时幂等补列并可正常纠错', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const f = fixture({ corrector, legacyTable: true });
  try {
    const columns = (f.db.prepare('PRAGMA table_info(meeting_caption_segments)').all() as { name: string }[]).map(column => column.name);
    assert.ok(columns.includes('corrected_text'));
    assert.ok(columns.includes('correction_note'));
    await speak(f, '明天开副盘会', 0, 200);
    await settle();
    assert.equal(f.row(f.segmentId()!)?.corrected_text, '明天开复盘会');
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});

test('未注入纠错器时完全保持原有行为', async () => {
  const f = fixture();
  try {
    await speak(f, '明天开副盘会', 0, 200);
    await settle();
    const id = f.segmentId()!;
    assert.equal(f.row(id)?.text, '明天开副盘会');
    assert.equal(f.row(id)?.corrected_text, null);
    assert.deepEqual(f.finalizations, [f.meetingId]);
  } finally {
    f.captions.shutdown();
    f.db.close();
  }
});
