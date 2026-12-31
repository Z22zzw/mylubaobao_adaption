import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { createRecordingStore } from './recording-store.ts';

const meetingId = 'meeting-one';
const owner = 'window-one';
const otherOwner = 'window-two';
const firstTime = 10_000;
const oneSecond = Buffer.alloc(32_000, 17);
const tail = Buffer.alloc(3_200, 35);

function fixture(db: DatabaseSync) {
  const migration = new URL('../../db/migrations/002-meetings.sql', import.meta.url);
  db.exec(readFileSync(migration, 'utf8'));
  db.prepare('INSERT INTO meetings VALUES (?, 1, ?)').run(meetingId, JSON.stringify({ phase: 'draft' }));
  let time = firstTime;
  const store = createRecordingStore(db, () => time);

  return {
    store,
    setTime(at: number) { time = at; },
    changePhase(phase: Exclude<MeetingPhase, 'draft'>, at: number) {
      time = at;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify({ phase }), meetingId);
        store.transition(meetingId, phase, at);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

test('a confirmed gap before the first PCM is recorded once at the start of the capture', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    const startedAt = firstTime + 2_100;
    setTime(startedAt + 100);
    const chunk = { ownerId: owner, generation: 1, sequence: 0, startedAt, initialGapMs: 2_500 };
    assert.throws(() => store.append(meetingId, { ...chunk, sequence: 1 }, tail), { statusCode: 400 });
    assert.equal(store.append(meetingId, chunk, tail).savedMs, 100);
    assert.equal(store.append(meetingId, chunk, tail).savedMs, 100);
    store.stop(meetingId, owner, 1, 'transition');
    changePhase('ended', startedAt + 100);
    assert.deepEqual(store.archive(meetingId).gaps, [{ startedAt: firstTime, endedAt: startedAt, reason: 'interrupted' }]);
    assert.equal(store.archive(meetingId).availability, 'partial');
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime), [
      { playbackStartFrame: 0, playbackEndFrame: 1_600, meetingStartMs: 2_100 },
    ]);
    assert.deepEqual([...store.wavParts(meetingId)][1], tail);
  } finally {
    db.close();
  }
});

test('locks one capture owner, preserves a clean pause and tail, and streams exact WAV bytes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    assert.throws(() => store.start(meetingId, owner), { statusCode: 409 });
    changePhase('running', firstTime);
    const start = store.start(meetingId, owner);
    assert.equal(start.generation, 1);
    assert.equal(store.start(meetingId, owner).generation, 1);
    assert.throws(() => store.start(meetingId, otherOwner), { statusCode: 409 });

    setTime(firstTime + 1_000);
    const input = { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime };
    assert.equal(store.append(meetingId, input, oneSecond).savedMs, 1_000);
    assert.equal(store.append(meetingId, input, oneSecond).nextSequence, 1);
    assert.throws(() => store.append(meetingId, input, Buffer.from([1, 2])), { statusCode: 409 });

    assert.equal(store.stop(meetingId, owner, 1, 'transition').status, 'paused');
    changePhase('paused', firstTime + 1_000);
    assert.equal(store.heartbeat(meetingId, owner, 1).owned, true);
    assert.throws(() => store.append(meetingId, input, oneSecond), { statusCode: 409 });
    changePhase('running', firstTime + 3_000);
    const resumed = store.start(meetingId, owner);
    assert.equal(resumed.generation, 2);
    assert.equal(resumed.nextSequence, 0);
    assert.throws(() => store.append(meetingId, input, oneSecond), { statusCode: 409 });

    setTime(firstTime + 3_100);
    store.append(meetingId, {
      ownerId: owner, generation: 2, sequence: 0, startedAt: firstTime + 3_000,
    }, tail);
    store.stop(meetingId, owner, 2, 'transition');
    changePhase('ended', firstTime + 3_100);
    const archive = store.archive(meetingId);
    assert.equal(archive.durationMs, 1_100);
    assert.equal(archive.byteLength, 44 + oneSecond.length + tail.length);
    assert.equal(archive.availability, 'complete');
    assert.deepEqual(archive.gaps, [{ reason: 'paused', startedAt: firstTime + 1_000, endedAt: firstTime + 3_000 }]);
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime - 250), [
      { playbackStartFrame: 0, playbackEndFrame: 16_000, meetingStartMs: 250 },
      { playbackStartFrame: 16_000, playbackEndFrame: 17_600, meetingStartMs: 3_250 },
    ]);
    assert.equal(store.heartbeat(meetingId, owner, 2).owned, false);

    const first = store.wavParts(meetingId)[Symbol.iterator]();
    const header = first.next().value;
    assert.ok(header);
    assert.equal(header.toString('ascii', 0, 4), 'RIFF');
    assert.equal(header.readUInt16LE(22), 1);
    assert.equal(header.readUInt32LE(24), 16_000);
    assert.equal(header.readUInt16LE(34), 16);
    assert.equal(header.readUInt32LE(40), 35_200);
    assert.deepEqual(Buffer.concat([...store.wavParts(meetingId)]), Buffer.concat([header, oneSecond, tail]));
    assert.deepEqual(first.next().value, oneSecond);
  } finally {
    db.close();
  }
});

test('takes over a stuck window immediately instead of waiting out the lease', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 1_000);
    store.append(meetingId, { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime }, oneSecond);

    // 另一个窗口在租约有效期内接管：旧录音按中断收尾，不必等满 60s。
    setTime(firstTime + 2_000);
    assert.throws(() => store.start(meetingId, otherOwner), { statusCode: 409, code: 'RECORDING_BUSY' });
    const released = store.takeover(meetingId);
    assert.equal(released.owned, false);
    assert.equal(released.status, 'interrupted');
    assert.equal(released.leaseUntil, null);

    // 旧窗口随后再发分片会被拒，接管方拿到新代次并接着记。
    assert.throws(() => store.append(meetingId, {
      ownerId: owner, generation: 1, sequence: 1, startedAt: firstTime + 1_000,
    }, tail), { statusCode: 409, code: 'RECORDING_OWNER' });
    const claimed = store.start(meetingId, otherOwner);
    assert.equal(claimed.generation, 2);
    assert.equal(claimed.nextSequence, 0);
    assert.equal(claimed.owned, true);
    setTime(firstTime + 2_100);
    store.append(meetingId, { ownerId: otherOwner, generation: 2, sequence: 0, startedAt: firstTime + 2_000 }, tail);

    store.stop(meetingId, otherOwner, 2, 'manual');
    changePhase('ended', firstTime + 2_100);
    const archive = store.archive(meetingId);
    assert.equal(archive.durationMs, 1_100);
    assert.deepEqual(archive.gaps, [
      { reason: 'unconfirmed-tail', startedAt: firstTime + 1_000, endedAt: firstTime + 2_000 },
    ]);
  } finally {
    db.close();
  }
});

test('gates stale capture and records the unsettled tail on a different window ending the meeting', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 1_000);
    const input = { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime };
    store.append(meetingId, input, oneSecond);
    changePhase('ended', firstTime + 1_300);
    assert.throws(() => store.append(meetingId, { ...input, sequence: 1, startedAt: firstTime + 1_000 }, tail),
      { statusCode: 409 });
    const archive = store.archive(meetingId);
    assert.equal(archive.availability, 'partial');
    assert.deepEqual(archive.gaps, [{
      reason: 'unconfirmed-tail', startedAt: firstTime + 1_000, endedAt: firstTime + 1_300,
    }]);
  } finally {
    db.close();
  }
});

test('records a delayed restart from the time the meeting resumed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 1_000);
    store.append(meetingId, { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime }, oneSecond);
    store.stop(meetingId, owner, 1, 'transition');
    changePhase('paused', firstTime + 1_000);
    changePhase('running', firstTime + 3_000);
    setTime(firstTime + 5_000);
    store.start(meetingId, owner);
    assert.deepEqual(store.archive(meetingId).gaps, [
      { reason: 'paused', startedAt: firstTime + 1_000, endedAt: firstTime + 3_000 },
      { reason: 'interrupted', startedAt: firstTime + 3_000, endedAt: firstTime + 5_000 },
    ]);
  } finally {
    db.close();
  }
});

test('expires abandoned leases without merging distinct capture windows and preserves audio on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-recording-'));
  const path = join(directory, 'test.sqlite');
  let db = new DatabaseSync(path);
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 1_000);
    store.append(meetingId, { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime }, oneSecond);
    // 租约 60s：演示中切网、换屏常让心跳停十几秒，必须撑住；超过一分钟才算放弃。
    const reclaimedAt = firstTime + 62_000;
    setTime(reclaimedAt);
    assert.equal(store.status(meetingId, owner).status, 'interrupted');
    assert.equal(store.start(meetingId, otherOwner).generation, 2);
    assert.throws(() => store.heartbeat(meetingId, owner, 1), { statusCode: 409 });
    setTime(reclaimedAt + 100);
    store.append(meetingId, {
      ownerId: otherOwner, generation: 2, sequence: 0, startedAt: reclaimedAt,
    }, tail);
    store.stop(meetingId, otherOwner, 2, 'manual');
    changePhase('ended', reclaimedAt + 100);
    db.close();

    db = new DatabaseSync(path);
    const reopened = createRecordingStore(db, () => reclaimedAt + 100);
    const archive = reopened.archive(meetingId);
    assert.equal(archive.availability, 'partial');
    assert.deepEqual(archive.gaps, [{ reason: 'interrupted', startedAt: firstTime + 1_000, endedAt: reclaimedAt }]);
    const wav = Buffer.concat([...reopened.wavParts(meetingId)]);
    assert.equal(wav.length, archive.byteLength);
    assert.deepEqual(wav.subarray(44), Buffer.concat([oneSecond, tail]));
    assert.deepEqual(reopened.playbackTimeline(meetingId, firstTime - 225), [
      { playbackStartFrame: 0, playbackEndFrame: 16_000, meetingStartMs: 225 },
      { playbackStartFrame: 16_000, playbackEndFrame: 17_600, meetingStartMs: 62_225 },
    ]);

    db.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM recording_chunks').get()?.count, 0);
  } finally {
    if (db.isOpen) db.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('maps exact PCM frames and coalesces only truly contiguous source time', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 100);
    const lengths = [32, 2, 32, 32];
    for (const [sequence, length] of lengths.entries()) {
      store.append(meetingId, {
        ownerId: owner, generation: 1, sequence, startedAt: firstTime - 10 + sequence,
      }, Buffer.alloc(length, sequence + 1));
    }
    store.stop(meetingId, owner, 1, 'manual');
    changePhase('ended', firstTime + 100);
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime), [
      { playbackStartFrame: 0, playbackEndFrame: 17, meetingStartMs: -10 },
      { playbackStartFrame: 17, playbackEndFrame: 49, meetingStartMs: -8 },
    ]);
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime + 0.5), []);
  } finally {
    db.close();
  }
});

test('leaves valid WAV bytes playable when timeline metadata is corrupt or has extra chunks', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, setTime, changePhase } = fixture(db);
    changePhase('running', firstTime);
    store.start(meetingId, owner);
    setTime(firstTime + 1_000);
    store.append(meetingId, { ownerId: owner, generation: 1, sequence: 0, startedAt: firstTime }, oneSecond);
    store.stop(meetingId, owner, 1, 'manual');
    changePhase('ended', firstTime + 1_000);
    const original = Buffer.concat([...store.wavParts(meetingId)]);
    const setStarted = db.prepare('UPDATE recording_chunks SET started_at = ? WHERE meeting_id = ? AND sequence = 0');
    setStarted.run(9_223_372_036_854_775_807n, meetingId);
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime), []);
    assert.deepEqual(Buffer.concat([...store.wavParts(meetingId)]), original);
    setStarted.run(firstTime, meetingId);
    assert.equal(store.playbackTimeline(meetingId, firstTime).length, 1);

    db.prepare(`
      INSERT INTO recording_chunks (meeting_id, generation, sequence, started_at, digest, pcm)
      VALUES (?, 1, 1, ?, 'extra', ?)
    `).run(meetingId, firstTime + 1_000, tail);
    assert.deepEqual(store.playbackTimeline(meetingId, firstTime), []);
    assert.deepEqual(Buffer.concat([...store.wavParts(meetingId)]), original);
  } finally {
    db.close();
  }
});
