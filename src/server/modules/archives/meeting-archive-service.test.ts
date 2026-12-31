import assert from 'node:assert/strict';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import type { CaptionTranscript } from '../../../contracts/captions.ts';
import { defaultLayout } from '../../../contracts/layout.ts';
import type { MeetingArchiveDetail, MeetingArchiveRecord } from '../../../contracts/meeting-archive.ts';
import type { MeetingMinutes } from '../../../contracts/meeting-minutes.ts';
import type { RecordingArchive } from '../../../contracts/recording.ts';
import { createAssetStore } from '../assets/asset-store.ts';
import { zipEntries } from '../assets/office-formats.ts';
import { createMeetingArchiveService } from './meeting-archive-service.ts';

const meeting = {
  id: 'meeting-test', phase: 'ended', archiveStatus: 'partial', topic: '分组汇报',
  speaker: '本地试讲', startedAt: 1704067200000, endedAt: 1704067260000,
} as const;
function unescapeXml(value: string) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function workbookSheet(bytes: Buffer, index: number) {
  const entries = zipEntries(bytes);
  assert.ok(entries);
  const entry = entries.get('xl/worksheets/sheet' + index + '.xml');
  assert.ok(entry, 'sheet' + index);
  const xml = bytes.subarray(entry.start, entry.start + entry.size).toString('utf8');
  const values = [...xml.matchAll(/<(?:t|v)[^>]*>([\s\S]*?)<\/(?:t|v)>/g)].map(match => unescapeXml(match[1]));
  return values;
}

test('describes both surfaces and exports each verified original once, with accurate missing reasons', async (t) => {
  const db = new DatabaseSync(':memory:');
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-archive-'));
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const assets = createAssetStore(db, directory);
  const original = Buffer.from('这些是原文件字节\n');
  const shared = await assets.save({ name: '画面.png', kind: 'image', purpose: 'course', mime: 'image/png' }, original);
  const sameName = await assets.save({ name: '画面.png', kind: 'image', purpose: 'course', mime: 'image/png' }, Buffer.from('不同字节'));
  const missing = await assets.save({ name: '文件.txt', kind: 'text', purpose: 'course', mime: 'text/plain' }, original);
  const damaged = await assets.save({ name: '损坏.txt', kind: 'text', purpose: 'course', mime: 'text/plain' }, original);
  await unlink(join(directory, missing.id));
  await writeFile(join(directory, damaged.id), Buffer.alloc(original.length, 1));
  const unknownId = '13b798ed-c2cd-4e52-b2bb-f56cca6d90f9';

  const display = defaultLayout('display');
  display.courseQueue = [shared.id, missing.id, damaged.id];
  const mobile = defaultLayout('mobile');
  mobile.courseQueue = [shared.id, sameName.id, unknownId];
  mobile.background.assetId = shared.id;
  const record: MeetingArchiveRecord = { meeting, canDelete: false, layouts: { display, mobile } };
  const archive = createMeetingArchiveService(assets);
  const detail = archive.describe(record);

  assert.equal(detail.canDelete, false);
  assert.deepEqual(detail.meeting, meeting);
  assert.deepEqual(detail.assets.find(asset => asset.id === shared.id)?.uses, ['course', 'background']);
  assert.equal(detail.assets.filter(asset => asset.id === shared.id).length, 1);
  assert.equal(detail.assets.find(asset => asset.id === missing.id)?.available, false);
  assert.deepEqual(detail.assets.find(asset => asset.id === unknownId), {
    id: unknownId, name: null, kind: null, size: null, available: false, uses: ['course'],
  });

  const parts: Buffer[] = [];
  for await (const chunk of archive.exportZip(detail)) parts.push(chunk as Buffer);
  const zip = Buffer.concat(parts);
  const entries = zipEntries(zip);
  assert.ok(entries);
  const file = (name: string) => {
    const entry = entries.get(name);
    assert.ok(entry, name);
    const bytes = zip.subarray(entry.start, entry.start + entry.size);
    assert.equal(entry.method, 0);
    assert.equal(crc32(bytes), entry.checksum);
    return bytes;
  };
  assert.ok(!entries.has('meeting.json'));
  assert.ok(!entries.has('manifest.json'));
  assert.ok(!entries.has('questions.json'));
  const workbook = file('会议资料.xlsx');
  const workbookFiles = workbookSheet(workbook, 3).join('\n');
  assert.match(workbookFiles, /画面\.png/);
  assert.match(workbookFiles, /文件\.txt/);
  assert.match(workbookFiles, /未保存会议录音/);
  assert.match(workbookFiles, /SHA-256/);
  const originals = [...entries.keys()].filter(name => name.startsWith('assets/')).sort();
  assert.equal(originals.length, 2);
  assert.notEqual(originals[0], originals[1]);
  assert.deepEqual(file(originals[0]), original);
});

test('rejects an oversized ZIP before opening any original', () => {
  // 数量按 ZIP32 的 4 GiB 预算反推，并且 perAsset 要能整除 4 GiB：
  // 全部资产铺满 4 GiB 时必然被拒，把最后一个减 128 KiB 就落到上限之下。
  // 别依赖单文件上限常量，它调高后这里的规模假设会失效。
  const perAsset = 64 * 1024 * 1024;
  const assetCount = (4 * 1024 ** 3) / perAsset;
  const assets = {
    getMetadata() { throw new Error('size preflight should use the supplied description'); },
    openContent() { throw new Error('size preflight should not open files'); },
  };
  const detail: MeetingArchiveDetail = {
    meeting, canDelete: true,
    assets: Array.from({ length: assetCount }, (_, index) => ({
      id: String(index), name: '文件.mp4', size: perAsset, kind: 'video', uses: ['course'], available: true,
    })),
  };
  const archive = createMeetingArchiveService(assets);
  assert.throws(() => archive.checkExport(detail), { statusCode: 413, code: 'ARCHIVE_TOO_LARGE' });
  assert.throws(() => archive.exportZip(detail), { statusCode: 413, code: 'ARCHIVE_TOO_LARGE' });

  const last = detail.assets[detail.assets.length - 1];
  last.size = perAsset - 128 * 1024;
  assert.doesNotThrow(() => archive.checkExport(detail));
  const withQuestions = createMeetingArchiveService(assets, undefined, undefined, undefined,
    () => Array.from({ length: 125 }, (_, index) => ({
      sequence: index + 1, text: '问'.repeat(500), createdAt: meeting.startedAt,
    })));
  assert.throws(() => withQuestions.checkExport(detail), { statusCode: 413, code: 'ARCHIVE_TOO_LARGE' });
});

test('exports all original questions with only archive fields and includes an empty array for an empty meeting', async () => {
  const originalQuestions = Array.from({ length: 125 }, (_, index) => ({
    sequence: index + 1,
    text: index === 0 ? '原始问题？\n 保留空格。 ' : `提问 ${index + 1}`,
    createdAt: meeting.startedAt + index,
    participantId: 'private-participant',
  }));
  let questions = originalQuestions;
  let reads = 0;
  const archive = createMeetingArchiveService(
    { getMetadata: () => undefined, openContent: async () => undefined },
    undefined, undefined, undefined,
    (id: string) => {
      assert.equal(id, meeting.id);
      reads++;
      return questions;
    },
  );
  const detail = archive.describe({
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  });
  assert.equal(Object.hasOwn(detail, 'questions'), false);
  assert.equal(reads, 0);

  for (const expected of [originalQuestions, []]) {
    questions = expected;
    archive.checkExport(detail);
    const zip = Buffer.concat(await archive.exportZip(detail).toArray() as Buffer[]);
    const entries = zipEntries(zip);
    assert.ok(entries);
    const file = (name: string) => {
      const entry = entries.get(name);
      assert.ok(entry, name);
      const bytes = zip.subarray(entry.start, entry.start + entry.size);
      assert.equal(crc32(bytes), entry.checksum);
      return bytes;
    };
    assert.ok(!entries.has('questions.json'));
    assert.ok(!entries.has('manifest.json'));
    const sheet = workbookSheet(file('会议资料.xlsx'), 2).join('\n');
    assert.match(sheet, /提问/);
    if (expected.length) assert.match(sheet, /原始问题/);
    else assert.doesNotMatch(sheet, /原始问题/);
  }
  assert.equal(reads, 4);
});

test('exports the recorded WAV with its actual byte count, digest and gap timeline', async () => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  const audio = Buffer.from([1, 2, 3, 4]);
  const expected = Buffer.concat([header, audio]);
  const recording: RecordingArchive = {
    availability: 'partial', byteLength: expected.length, durationMs: 1,
    startedAt: meeting.startedAt, endedAt: meeting.endedAt,
    gaps: [
      { startedAt: meeting.startedAt + 1000, endedAt: meeting.startedAt + 2000, reason: 'paused' },
      { startedAt: meeting.startedAt + 4000, endedAt: meeting.startedAt + 6000, reason: 'unconfirmed-tail' },
    ],
  };
  let reads = 0;
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined }, {
    archive(id) {
      assert.equal(id, meeting.id);
      return recording;
    },
    *wavParts(id) {
      assert.equal(id, meeting.id);
      reads++;
      yield header;
      yield audio;
    },
  });
  const detail = archive.describe({
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  });
  assert.deepEqual(detail.recording, recording);
  archive.checkExport(detail);
  assert.equal(reads, 0);

  const parts: Buffer[] = [];
  for await (const chunk of archive.exportZip(detail)) parts.push(chunk as Buffer);
  const zip = Buffer.concat(parts);
  const entries = zipEntries(zip);
  assert.ok(entries);
  const wav = entries.get('recording.wav');
  assert.ok(wav);
  assert.equal(wav.checksum, crc32(expected));
  assert.deepEqual(zip.subarray(wav.start, wav.start + wav.size), expected);
  const workbookEntry = entries.get('会议资料.xlsx');
  assert.ok(workbookEntry);
  const workbookText = workbookSheet(zip.subarray(workbookEntry.start, workbookEntry.start + workbookEntry.size), 3).join('\n');
  assert.match(workbookText, /recording\.wav/);
  assert.match(workbookText, /有缺段/);
  assert.equal(reads, 2);
});

test('fails export when a same-size recording changes between the scan and the stream', async () => {
  const recording: RecordingArchive = {
    availability: 'complete', byteLength: 48, durationMs: 1,
    startedAt: meeting.startedAt, endedAt: meeting.endedAt, gaps: [],
  };
  let reads = 0;
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined }, {
    archive: () => recording,
    *wavParts() { yield Buffer.alloc(recording.byteLength, ++reads); },
  });
  const stream = archive.exportZip({ meeting, canDelete: true, assets: [], recording });
  await assert.rejects(stream.toArray(), /录音.*校验/);
});

test('archive detail derives a playback timeline only when audio and finalized captions are present', () => {
  const record: MeetingArchiveRecord = {
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  };
  const recording: RecordingArchive = {
    availability: 'complete', byteLength: 32_044, durationMs: 1_000,
    startedAt: meeting.startedAt + 2_000, endedAt: meeting.endedAt, gaps: [],
  };
  const timeline = [{ playbackStartFrame: 0, playbackEndFrame: 16_000, meetingStartMs: 2_000 }];
  const transcript: CaptionTranscript = {
    segments: [{ id: 'one', startMs: 2_100, endMs: 2_800, text: '定稿。' }], incomplete: false,
  };
  let hasCaptions = false;
  let timelineReads = 0;
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined }, {
    archive: () => recording,
    *wavParts() {},
    playbackTimeline(id: string, meetingStartedAt: number) {
      assert.equal(id, meeting.id);
      assert.equal(meetingStartedAt, meeting.startedAt);
      timelineReads++;
      return timeline;
    },
  }, () => hasCaptions ? transcript : undefined);
  assert.equal(archive.describe(record).playbackTimeline, undefined);
  assert.equal(timelineReads, 0);
  hasCaptions = true;
  assert.deepEqual(archive.describe(record).playbackTimeline, timeline);
  assert.equal(archive.describe(record, { includePlaybackTimeline: false }).playbackTimeline, undefined);
  assert.equal(timelineReads, 1);
});

test('exports exact UTF-8 SRT and unmodified transcript without creating audio', async () => {
  const late = 101 * 3_600_000 + 2 * 60_000 + 3_004;
  const firstText = '第一句。\r\n\r\n  \r\n保留原行  \r末行';
  const transcript = {
    segments: [{ id: 'one', startMs: 123, endMs: 800, text: firstText }, { id: 'two', startMs: late, endMs: late + 1_001, text: '最后一句。' }],
    incomplete: true,
  };
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined },
    undefined, id => {
      assert.equal(id, meeting.id);
      return transcript;
    });
  const detail = archive.describe({
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  });
  assert.deepEqual(detail.transcript, transcript);
  const zip = Buffer.concat(await archive.exportZip(detail).toArray() as Buffer[]);
  const entries = zipEntries(zip);
  assert.ok(entries);
  assert.deepEqual([...entries.keys()], ['逐字稿.txt', '带时间字幕.srt', '会议资料.xlsx']);
  const file = (name: string) => {
    const entry = entries.get(name);
    assert.ok(entry);
    const bytes = zip.subarray(entry.start, entry.start + entry.size);
    assert.equal(crc32(bytes), entry.checksum);
    return bytes;
  };
  const text = file('逐字稿.txt');
  assert.equal(text.toString('utf8'), firstText + '\n最后一句。\n');
  const srt = file('带时间字幕.srt');
  assert.deepEqual(srt, Buffer.from(
    '1\n00:00:00,123 --> 00:00:00,800\n第一句。\n保留原行  \n末行\n\n' +
    '2\n101:02:03,004 --> 101:02:04,005\n最后一句。\n', 'utf8',
  ));
  const issues = workbookSheet(file('会议资料.xlsx'), 3).join('\n');
  assert.match(issues, /转写有中断/);
  assert.match(issues, /字幕有中断.*已定稿/);
});

test('only reports timed captions as missing when there are no finalized segments or the source is incomplete', async () => {
  let transcript: CaptionTranscript | undefined;
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined },
    undefined, () => transcript);
  const record: MeetingArchiveRecord = {
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  };
  async function exportCaptions() {
    const zip = Buffer.concat(await archive.exportZip(archive.describe(record)).toArray() as Buffer[]);
    const entries = zipEntries(zip);
    assert.ok(entries);
    const workbook = entries.get('会议资料.xlsx');
    assert.ok(workbook);
    const issues = workbookSheet(zip.subarray(workbook.start, workbook.start + workbook.size), 3).join('\n');
    return { entries, issues };
  }

  const absent = await exportCaptions();
  assert.equal(absent.entries.has('带时间字幕.srt'), false);
  assert.match(absent.issues, /未保存带时间字幕/);

  transcript = { segments: [], incomplete: true };
  const empty = await exportCaptions();
  assert.equal(empty.entries.has('带时间字幕.srt'), false);
  assert.match(empty.issues, /中断.*未保存带时间字幕/);

  transcript = { segments: [{ id: 'complete', startMs: 0, endMs: 100, text: '完整。' }], incomplete: false };
  const complete = await exportCaptions();
  assert.equal(complete.entries.has('带时间字幕.srt'), true);
  assert.doesNotMatch(complete.issues, /未保存带时间字幕|字幕有中断/);
});

test('retains and verifies the previous minutes file when final generation fails', async () => {
  const version = {
    text: '# 分组汇报\n\n- 下周交初稿。', kind: 'incremental', revision: 3, updatedAt: meeting.endedAt - 1_000,
    coverage: { segmentCount: 2, firstSegmentId: 'first', lastSegmentId: 'second', startMs: 200, endMs: 12_500 },
    transcriptIncomplete: true,
  } as const;
  const minutes: MeetingMinutes = {
    meetingId: meeting.id, enabled: true, providerId: 'private-provider',
    status: 'error', version, error: 'private-provider error details',
  };
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined },
    undefined, undefined, id => {
      assert.equal(id, meeting.id);
      return minutes;
    });
  const detail = archive.describe({
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  });
  assert.deepEqual(detail.minutes?.version, version);
  archive.checkExport(detail);
  const zip = Buffer.concat(await archive.exportZip(detail).toArray() as Buffer[]);
  const entries = zipEntries(zip);
  assert.ok(entries);
  const file = (name: string) => {
    const entry = entries.get(name);
    assert.ok(entry, name);
    const bytes = zip.subarray(entry.start, entry.start + entry.size);
    assert.equal(crc32(bytes), entry.checksum);
    return bytes;
  };
  const body = file('课堂纪要.md');
  assert.equal(body.toString('utf8'), version.text);
  const workbook = file('会议资料.xlsx');
  const fileSheet = workbookSheet(workbook, 3).join('\n');
  assert.match(fileSheet, /课堂纪要\.md/);
  assert.doesNotMatch(fileSheet, /private-provider/);
  const infoSheet = workbookSheet(workbook, 1).join('\n');
  assert.match(infoSheet, /3/);
  const issues = workbookSheet(workbook, 3).join('\n');
  assert.match(issues, /最终版课堂纪要.*失败.*上一版/);
  assert.match(issues, /逐字稿有中断/);
});

test('does not add a placeholder minutes file or detail when minutes were not enabled', async () => {
  const archive = createMeetingArchiveService({ getMetadata: () => undefined, openContent: async () => undefined },
    undefined, undefined, id => ({
      meetingId: id, enabled: false, providerId: null, status: 'idle', version: null, error: null,
    }));
  const detail = archive.describe({
    meeting, canDelete: true, layouts: { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
  });
  assert.equal(detail.minutes, undefined);
  const zip = Buffer.concat(await archive.exportZip(detail).toArray() as Buffer[]);
  const entries = zipEntries(zip);
  assert.ok(entries);
  assert.equal(entries.has('课堂纪要.md'), false);
  const entry = entries.get('会议资料.xlsx');
  assert.ok(entry);
  const issues = workbookSheet(zip.subarray(entry.start, entry.start + entry.size), 3).join('\n');
  assert.match(issues, /本场未保存课堂纪要/);
});
