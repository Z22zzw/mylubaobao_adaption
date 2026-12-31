import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingCommand, MeetingSnapshot } from '../../../contracts/meeting.ts';
import type { MeetingMinutesVersion } from '../../../contracts/meeting-minutes.ts';
import { createCaptionService } from '../captions/caption-service.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createMinutesService } from '../minutes/minutes-service.ts';
import { createRecordingStore } from '../recordings/recording-store.ts';
import { createLatestMeetingMaterialsReader } from './read-latest-meeting-materials.ts';

type Action<T = MeetingCommand> = T extends MeetingCommand ? Omit<T, 'requestId' | 'expectedRevision'> : never;

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  let now = 1_000;
  const meetings = createMeetingStore(db, () => false, () => now);
  const recordings = createRecordingStore(db);
  const captions = createCaptionService(db, {
    readMeeting: meetings.getMeeting,
    recordingStatus: recordings.status,
    recognizer: () => { throw new Error('读取存档不应启动语音识别'); },
  });
  const minutes = createMinutesService(db, {
    readMeeting: id => {
      const phase = meetings.readPhase(id);
      return phase ? { phase } : null;
    },
    getProvider: () => undefined,
    readCaptions: captions.readFinalized,
  });
  t.after(async () => {
    captions.shutdown();
    await minutes.shutdown();
    db.close();
  });
  function command(meeting: MeetingSnapshot, action: Action) {
    return meetings.applyCommand(meeting.id, { ...action, requestId: randomUUID(), expectedRevision: meeting.revision });
  }
  function archive(topic: string) {
    const named = command(meetings.getCurrent(), { action: 'update-metadata', topic, speaker: '测试演讲人' });
    const started = command(named, { action: 'start' });
    now += 30_000;
    const ended = command(started, { action: 'end' });
    command(ended, { action: 'exit' });
    return ended;
  }
  function persistMinutes(meetingId: string, text: string) {
    const version = {
      text, kind: 'final', revision: 1, updatedAt: now, transcriptIncomplete: false,
      coverage: { segmentCount: 1, firstSegmentId: 'first', lastSegmentId: 'first', startMs: 0, endMs: 600 },
    } satisfies MeetingMinutesVersion;
    db.prepare("INSERT INTO meeting_minutes (meeting_id, provider_id, status, version_json, error, final_requested) VALUES (?, NULL, 'final', ?, NULL, 1)").run(meetingId, JSON.stringify(version));
  }
  function persistTranscript(meetingId: string, lines: string[], incomplete: boolean) {
    db.prepare("INSERT INTO meeting_caption_transcripts VALUES (?, 'stopped', ?)").run(meetingId, incomplete ? 1 : 0);
    const insert = db.prepare('INSERT INTO meeting_caption_segments (id, meeting_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)');
    lines.forEach((text, index) => insert.run(randomUUID(), meetingId, index * 2_000, index * 2_000 + 600, text));
  }
  const read = createLatestMeetingMaterialsReader({
    readLatestArchive: meetings.readLatestArchive, readVersion: minutes.readVersion, readFinalized: captions.readFinalized,
  });
  return { read, archive, persistMinutes, persistTranscript, meetings };
}

test('reads only the latest ended meeting from the real archive, minutes and finalized caption stores', t => {
  const { read, archive, persistMinutes, persistTranscript, meetings } = fixture(t);
  assert.equal(read(), null);
  const old = archive('较旧会议');
  persistMinutes(old.id, '旧会议决定');
  const latest = archive('决策复盘');
  persistMinutes(latest.id, '将物料清单交给主持人复核。');
  persistTranscript(latest.id, ['物料清单交主持人复核。', '明天前完成。'], false);
  const current = meetings.getCurrent();
  persistMinutes(current.id, '未结束会议中的内容');

  assert.deepEqual(read(), {
    meetingId: latest.id, topic: '决策复盘', endedAt: latest.endedAt,
    minutes: { kind: 'final', text: '将物料清单交给主持人复核。', truncated: false },
    transcript: { sections: [
      { startMs: 0, endMs: 600, text: '物料清单交主持人复核。', truncated: false },
      { startMs: 2_000, endMs: 2_600, text: '明天前完成。', truncated: false },
    ], incomplete: false, hasMore: false },
  });
  archive('先前的当前会议');
  const emptyLatest = archive('无资料的最新会议');
  assert.deepEqual(read(), {
    meetingId: emptyLatest.id, topic: '无资料的最新会议', endedAt: emptyLatest.endedAt,
    minutes: null, transcript: { sections: [], incomplete: false, hasMore: false },
  });
});

test('bounded excerpts carry time ranges and distinguish missing transcript from clipping', t => {
  const { read, archive, persistMinutes, persistTranscript } = fixture(t);
  const latest = archive('长会议');
  persistMinutes(latest.id, '字'.repeat(2_399) + '📌' + '仍有原文');
  const longer = '字'.repeat(359) + '📌' + '仍有原文';
  persistTranscript(latest.id, [longer, ...Array.from({ length: 8 }, (_, index) => '段落 ' + index)], true);
  const evidence = read();
  assert.ok(evidence);
  assert.deepEqual(evidence.minutes, { kind: 'final', text: '字'.repeat(2_399), truncated: true });
  assert.equal(evidence.transcript.incomplete, true);
  assert.equal(evidence.transcript.hasMore, true);
  assert.equal(evidence.transcript.sections.length, 6);
  assert.deepEqual(evidence.transcript.sections[0], {
    startMs: 0, endMs: 600, text: '字'.repeat(359), truncated: true,
  });
  assert.equal(evidence.transcript.sections.at(-1)?.startMs, 10_000);
});
