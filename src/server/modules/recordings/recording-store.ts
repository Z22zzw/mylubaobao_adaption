import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import {
  recordingLimits, type RecordingArchive, type RecordingGap, type RecordingPlaybackSpan, type RecordingStatus,
} from '../../../contracts/recording.ts';

type RecordingRow = {
  meeting_id: string;
  status: Exclude<RecordingStatus['status'], 'idle'>;
  owner_id: string | null;
  generation: number;
  next_sequence: number;
  lease_until: number | null;
  byte_count: number;
  started_at: number | null;
  ended_at: number | null;
  span_started_at: number | null;
  last_chunk_ended_at: number | null;
  gap_started_at: number | null;
  gap_reason: RecordingGap['reason'] | null;
};

type ChunkIdentity = { ownerId: string; generation: number; sequence: number; startedAt: number; initialGapMs?: number };
type StopReason = 'manual' | 'transition' | 'interrupted';
type MeetingRow = { phase: MeetingPhase; is_current: number };

const wavHeaderBytes = 44;
const maxWaveDataBytes = 0xffff_ffff - 36;
const bytesPerSecond = recordingLimits.sampleRate * recordingLimits.bytesPerSample;
const clockToleranceMs = 1_000;
const sequenceToleranceMs = 2;
const resumeHandoffMs = 250;
const duration = (bytes: number) => bytes * 1_000 / bytesPerSecond;

export class RecordingError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function requireOwner(row: RecordingRow | undefined, ownerId: string, generation: number): RecordingRow {
  if (row?.owner_id !== ownerId || row.generation !== generation) {
    throw new RecordingError(409, 'RECORDING_OWNER', '当前窗口已失去录音权限，请重新开启录音。');
  }
  return row;
}

function requireRunning(meeting: MeetingRow) {
  if (!meeting.is_current || meeting.phase !== 'running') {
    throw new RecordingError(409, 'RECORDING_PHASE', '会议进行中才能采集录音。');
  }
}

function waveHeader(pcmBytes: number) {
  const header = Buffer.alloc(wavHeaderBytes);
  header.write('RIFF');
  header.writeUInt32LE(pcmBytes + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(recordingLimits.sampleRate, 24);
  header.writeUInt32LE(bytesPerSecond, 28);
  header.writeUInt16LE(recordingLimits.bytesPerSample, 32);
  header.writeUInt16LE(recordingLimits.bytesPerSample * 8, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes, 40);
  return header;
}

function setGap(row: RecordingRow, startedAt: number, reason: RecordingGap['reason']) {
  row.gap_started_at = startedAt;
  row.gap_reason = reason;
}

function captureEnd(row: RecordingRow, time: number) {
  return Math.min(time, row.last_chunk_ended_at ?? row.span_started_at ?? time);
}

function availability(bytes: number, incomplete: boolean): RecordingArchive['availability'] {
  if (!bytes) return 'none';
  return incomplete ? 'partial' : 'complete';
}

export function createRecordingStore(db: DatabaseSync, now = Date.now) {
  const migration = readFileSync(new URL('../../db/migrations/007-recordings.sql', import.meta.url), 'utf8');
  transaction(db, () => db.exec(migration));

  const readMeeting = db.prepare("SELECT json_extract(state, '$.phase') AS phase, is_current FROM meetings WHERE id = ?");
  const readRecording = db.prepare('SELECT * FROM meeting_recordings WHERE meeting_id = ?');
  const readAudioOwner = db.prepare(`
    SELECT 1 FROM meeting_recordings WHERE owner_id IS NOT NULL AND lease_until > ? LIMIT 1
  `);
  const writeRecording = db.prepare(`
    INSERT INTO meeting_recordings (meeting_id, status, owner_id, generation, next_sequence, lease_until,
      byte_count, started_at, ended_at, span_started_at, last_chunk_ended_at, gap_started_at, gap_reason)
    VALUES ($meeting_id, $status, $owner_id, $generation, $next_sequence, $lease_until,
      $byte_count, $started_at, $ended_at, $span_started_at, $last_chunk_ended_at, $gap_started_at, $gap_reason)
    ON CONFLICT (meeting_id) DO UPDATE SET status = excluded.status, owner_id = excluded.owner_id,
      generation = excluded.generation, next_sequence = excluded.next_sequence, lease_until = excluded.lease_until,
      byte_count = excluded.byte_count, started_at = excluded.started_at, ended_at = excluded.ended_at,
      span_started_at = excluded.span_started_at, last_chunk_ended_at = excluded.last_chunk_ended_at,
      gap_started_at = excluded.gap_started_at, gap_reason = excluded.gap_reason
  `);
  const readChunk = db.prepare('SELECT started_at, digest FROM recording_chunks WHERE meeting_id = ? AND generation = ? AND sequence = ?');
  const addChunk = db.prepare('INSERT INTO recording_chunks (meeting_id, generation, sequence, started_at, digest, pcm) VALUES (?, ?, ?, ?, ?, ?)');
  const nextWavePart = db.prepare('SELECT ordinal, pcm FROM recording_chunks WHERE meeting_id = ? AND ordinal > ? ORDER BY ordinal LIMIT 1');
  const readPlaybackBytes = db.prepare('SELECT byte_count FROM meeting_recordings WHERE meeting_id = ? AND byte_count BETWEEN 1 AND ?');
  const readPlaybackChunks = db.prepare(`
    SELECT ordinal, started_at, length(pcm) AS byte_length FROM recording_chunks
    WHERE meeting_id = ? ORDER BY ordinal
  `);
  readPlaybackChunks.setReadBigInts(true);
  const readGaps = db.prepare('SELECT started_at AS startedAt, ended_at AS endedAt, reason FROM recording_gaps WHERE meeting_id = ? ORDER BY ordinal');
  const readArchiveAvailability = db.prepare(`
    SELECT byte_count, (gap_reason <> 'paused' AND gap_started_at < ?) OR EXISTS (
      SELECT 1 FROM recording_gaps WHERE meeting_id = r.meeting_id AND reason <> 'paused'
    ) AS incomplete FROM meeting_recordings r WHERE r.meeting_id = ?
  `);
  const addGap = db.prepare('INSERT INTO recording_gaps (meeting_id, started_at, ended_at, reason) VALUES (?, ?, ?, ?)');

  function meeting(id: string): MeetingRow {
    const row = readMeeting.get(id) as MeetingRow | undefined;
    if (!row) throw new RecordingError(404, 'NOT_FOUND', '找不到该场会议。');
    return row;
  }

  function recording(id: string) {
    return readRecording.get(id) as RecordingRow | undefined;
  }

  function save(row: RecordingRow) {
    writeRecording.run(row);
  }

  function gap(id: string, startedAt: number, endedAt: number, reason: RecordingGap['reason']) {
    if (endedAt > startedAt) addGap.run(id, startedAt, endedAt, reason);
  }

  function closeGap(row: RecordingRow, at: number, minimumMs = 0) {
    if (row.gap_started_at !== null && row.gap_reason && at - row.gap_started_at >= minimumMs) {
      gap(row.meeting_id, row.gap_started_at, at, row.gap_reason);
    }
    row.gap_started_at = null;
    row.gap_reason = null;
  }

  function expire(row: RecordingRow | undefined, at: number) {
    if (!row || row.lease_until === null || row.lease_until > at) return row;
    if (row.status === 'recording') setGap(row, captureEnd(row, row.lease_until), 'interrupted');
    else if (!row.gap_reason) setGap(row, row.lease_until, 'interrupted');
    row.status = 'interrupted';
    row.owner_id = null;
    row.lease_until = null;
    row.span_started_at = null;
    save(row);
    return row;
  }

  function snapshot(id: string, current: MeetingRow, row: RecordingRow | undefined, at: number, ownerId?: string): RecordingStatus {
    return {
      meetingId: id, phase: current.phase, status: row?.status ?? 'idle',
      owned: Boolean(ownerId && ownerId === row?.owner_id && current.phase !== 'ended'),
      generation: row?.generation ?? null, nextSequence: row?.next_sequence ?? 0, serverTime: at,
      leaseUntil: row?.lease_until ?? null, savedMs: duration(row?.byte_count ?? 0),
    };
  }

  function change<T>(id: string, work: (current: MeetingRow, row: RecordingRow | undefined, at: number) => T): T {
    return transaction(db, () => {
      const at = now();
      const current = meeting(id);
      return work(current, expire(recording(id), at), at);
    });
  }

  return {
    hasAudioOwner: () => Boolean(readAudioOwner.get(now())),
    status(id: string, ownerId?: string) {
      return change(id, (current, row, at) => snapshot(id, current, row, at, ownerId));
    },

    start(id: string, ownerId: string) {
      return change(id, (current, row, at) => {
        requireRunning(current);
        if (row?.owner_id && row.owner_id !== ownerId) {
          throw new RecordingError(409, 'RECORDING_BUSY', '另一个窗口正在负责本场录音。');
        }
        if (row?.status === 'recording' && row.owner_id === ownerId) {
          row.lease_until = at + recordingLimits.leaseMs;
          save(row);
          return snapshot(id, current, row, at, ownerId);
        }
        if (row) {
          const handoff = row.status === 'paused' && row.gap_reason === 'interrupted';
          closeGap(row, at, handoff ? resumeHandoffMs : 0);
        }
        const next: RecordingRow = {
          meeting_id: id, status: 'recording', owner_id: ownerId,
          generation: (row?.generation ?? 0) + 1, next_sequence: 0,
          lease_until: at + recordingLimits.leaseMs, byte_count: row?.byte_count ?? 0,
          started_at: row?.started_at ?? null, ended_at: null, span_started_at: at, last_chunk_ended_at: null,
          gap_started_at: null, gap_reason: null,
        };
        save(next);
        return snapshot(id, current, next, at, ownerId);
      });
    },

    /**
     * 强制收回控制权：另一个窗口崩溃、断网或合盖后，不必等满租约才能继续录音。
     * 只负责把占用放掉（旧窗口的录音按中断收尾、缺口入档，代次交由下一次 start 递增），
     * 接管方随后走正常的 start，状态与「自己开录音」完全一致，不会留下假装在录的空壳。
     */
    takeover(id: string) {
      return change(id, (current, row, at) => {
        requireRunning(current);
        if (row?.owner_id) {
          if (row.status === 'recording') gap(id, captureEnd(row, at), at, 'unconfirmed-tail');
          closeGap(row, at);
          row.owner_id = null;
          row.lease_until = null;
          row.span_started_at = null;
          row.status = 'interrupted';
          row.gap_started_at = null;
          row.gap_reason = null;
          save(row);
        }
        return snapshot(id, current, row, at);
      });
    },

    heartbeat(id: string, ownerId: string, generation: number) {
      return change(id, (current, row, at) => {
        if (current.phase === 'ended') return snapshot(id, current, row, at);
        const active = requireOwner(row, ownerId, generation);
        active.lease_until = at + recordingLimits.leaseMs;
        save(active);
        return snapshot(id, current, active, at, ownerId);
      });
    },

    stop(id: string, ownerId: string, generation: number, reason: StopReason) {
      return change(id, (current, row, at) => {
        const active = requireOwner(row, ownerId, generation);
        if (reason === 'transition') {
          active.status = 'paused';
          active.lease_until = at + recordingLimits.leaseMs;
        } else {
          active.status = reason === 'manual' ? 'stopped' : 'interrupted';
          active.owner_id = null;
          active.lease_until = null;
          if (reason === 'manual') {
            closeGap(active, at);
            active.ended_at = at;
          } else if (!active.gap_reason) setGap(active, captureEnd(active, at), 'interrupted');
        }
        active.span_started_at = null;
        save(active);
        return snapshot(id, current, active, at, ownerId);
      });
    },

    append(id: string, identity: ChunkIdentity, bytes: Buffer) {
      const { ownerId, generation, sequence, startedAt, initialGapMs = 0 } = identity;
      if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(startedAt) || startedAt < 0 ||
          !Number.isSafeInteger(initialGapMs) || initialGapMs < 0 || initialGapMs > recordingLimits.inputStallMs ||
          (initialGapMs > 0 && sequence !== 0) ||
          bytes.length < 2 || bytes.length > recordingLimits.maxChunkBytes || bytes.length % recordingLimits.bytesPerSample) {
        throw new RecordingError(400, 'RECORDING_CHUNK', '录音分段格式无效。');
      }
      return change(id, (current, row, at) => {
        requireRunning(current);
        const active = requireOwner(row, ownerId, generation);
        if (active.status !== 'recording' || active.span_started_at === null) {
          throw new RecordingError(409, 'RECORDING_PHASE', '这段录音已关闭。');
        }

        const digest = createHash('sha256').update(bytes).digest('hex');
        if (sequence < active.next_sequence) {
          const previous = readChunk.get(id, generation, sequence);
          if (previous?.digest === digest && previous.started_at === startedAt) return snapshot(id, current, active, at, ownerId);
        }
        if (sequence !== active.next_sequence) {
          throw new RecordingError(409, 'RECORDING_SEQUENCE', '录音分段序号已变化，请重新开启录音。');
        }

        const last = active.last_chunk_ended_at;
        if (startedAt < active.span_started_at - clockToleranceMs ||
            startedAt + duration(bytes.length) > at + clockToleranceMs ||
            (last !== null && startedAt < last - sequenceToleranceMs)) {
          throw new RecordingError(409, 'RECORDING_TIME', '录音分段的时间不连续，请重新开启录音。');
        }
        if (active.byte_count + bytes.length > maxWaveDataBytes) {
          throw new RecordingError(413, 'RECORDING_LIMIT', '录音已达到 WAV 大小上限。');
        }
        if (last !== null && startedAt > last + sequenceToleranceMs) gap(id, last, startedAt, 'interrupted');
        if (initialGapMs > 0) gap(id, Math.max(active.span_started_at, startedAt - initialGapMs), startedAt, 'interrupted');
        addChunk.run(id, generation, sequence, startedAt, digest, bytes);
        active.byte_count += bytes.length;
        active.next_sequence += 1;
        active.started_at ??= startedAt;
        active.last_chunk_ended_at = Math.max(startedAt, last ?? startedAt) + Math.round(duration(bytes.length));
        active.lease_until = at + recordingLimits.leaseMs;
        save(active);
        return snapshot(id, current, active, at, ownerId);
      });
    },

    // The meeting store calls this inside the transaction that changes phase.
    transition(id: string, phase: Exclude<MeetingPhase, 'draft'>, at: number) {
      const row = expire(recording(id), at);
      if (!row || row.status === 'stopped') return;
      if (row.status === 'recording' && phase !== 'running') {
        gap(id, captureEnd(row, at), at, 'unconfirmed-tail');
        row.span_started_at = null;
      }
      closeGap(row, at);
      if (phase === 'paused') {
        setGap(row, at, 'paused');
        if (row.owner_id) row.status = 'paused';
      } else if (phase === 'ended') {
        row.status = 'stopped';
        row.owner_id = null;
        row.lease_until = null;
        row.ended_at = at;
      } else if (row.status === 'paused' || row.status === 'interrupted') setGap(row, at, 'interrupted');
      save(row);
    },

    archiveAvailability(id: string): RecordingArchive['availability'] {
      const row = readArchiveAvailability.get(now(), id) as { byte_count: number; incomplete: number | null } | undefined;
      return availability(row?.byte_count ?? 0, row?.incomplete === 1);
    },

    archive(id: string): RecordingArchive {
      return change(id, (_current, row, at) => {
        const stored = readGaps.all(id) as unknown as RecordingGap[];
        const gaps = stored.map(({ startedAt, endedAt, reason }) => ({ startedAt, endedAt, reason }));
        if (row && row.gap_started_at !== null && row.gap_reason && at > row.gap_started_at) {
          gaps.push({ startedAt: row.gap_started_at, endedAt: at, reason: row.gap_reason });
        }
        const bytes = row?.byte_count ?? 0;
        return {
          byteLength: bytes ? bytes + wavHeaderBytes : 0,
          durationMs: duration(bytes), startedAt: row?.started_at ?? null, endedAt: row?.ended_at ?? null, gaps,
          availability: availability(bytes, gaps.some(item => item.reason !== 'paused')),
        };
      });
    },

    playbackTimeline(id: string, meetingStartedAt: number): RecordingPlaybackSpan[] {
      if (!Number.isSafeInteger(meetingStartedAt) || meetingStartedAt < 0) return [];
      const bytes = readPlaybackBytes.get(id, maxWaveDataBytes)?.byte_count;
      if (typeof bytes !== 'number' || bytes % recordingLimits.bytesPerSample) return [];
      const totalFrames = bytes / recordingLimits.bytesPerSample;
      const spans: RecordingPlaybackSpan[] = [];
      let playbackFrame = 0;
      for (const chunk of readPlaybackChunks.iterate(id)) {
        const ordinal = Number(chunk.ordinal);
        const startedAt = Number(chunk.started_at);
        const chunkBytes = Number(chunk.byte_length);
        if (typeof chunk.started_at !== 'bigint' || !Number.isSafeInteger(startedAt) || startedAt < 0 ||
            !Number.isSafeInteger(ordinal) || ordinal <= 0 ||
            !Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > recordingLimits.maxChunkBytes ||
            chunkBytes % recordingLimits.bytesPerSample) return [];
        const playbackEndFrame = playbackFrame + chunkBytes / recordingLimits.bytesPerSample;
        if (playbackEndFrame > totalFrames) return [];
        const meetingStartMs = startedAt - meetingStartedAt;
        const last = spans.at(-1);
        if (last && meetingStartMs - last.meetingStartMs ===
            (last.playbackEndFrame - last.playbackStartFrame) * 1_000 / recordingLimits.sampleRate) {
          last.playbackEndFrame = playbackEndFrame;
        } else {
          spans.push({ playbackStartFrame: playbackFrame, playbackEndFrame, meetingStartMs });
        }
        playbackFrame = playbackEndFrame;
      }
      return playbackFrame === totalFrames ? spans : [];
    },

    *wavParts(id: string): Iterable<Buffer> {
      const bytes = recording(id)?.byte_count ?? 0;
      if (!bytes) return;
      yield waveHeader(bytes);
      let ordinal = 0;
      let remaining = bytes;
      while (remaining) {
        const part = nextWavePart.get(id, ordinal) as { ordinal: number; pcm: Uint8Array } | undefined;
        if (!part || part.pcm.length > remaining) {
          throw new RecordingError(409, 'RECORDING_CHANGED', '录音已变化，无法继续读取。');
        }
        ordinal = part.ordinal;
        remaining -= part.pcm.length;
        yield Buffer.from(part.pcm);
      }
    },
  };
}
