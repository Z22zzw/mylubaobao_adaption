import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { maxAssetBytes, type AssetPurpose } from '../../../contracts/assets.ts';
import { formatCaptionTime, type CaptionTranscript } from '../../../contracts/captions.ts';
import {
  archiveMinutesIssue, archiveMissingMaterials, type ArchiveQuestion, type MeetingArchiveAsset, type MeetingArchiveDetail,
  type MeetingArchiveRecord,
} from '../../../contracts/meeting-archive.ts';
import type { MeetingMinutes } from '../../../contracts/meeting-minutes.ts';
import { minutesNarrativeText } from '../../../contracts/meeting-minutes.ts';
import type { RecordingArchive, RecordingPlaybackSpan } from '../../../contracts/recording.ts';
import type { createAssetStore } from '../assets/asset-store.ts';
import { MeetingStoreError } from '../meetings/meeting-service.ts';
import { fitsZip32, zipStream } from './zip-stream.ts';
import { xlsxWorkbook, type SheetCell } from './xlsx-writer.ts';

type Assets = Pick<ReturnType<typeof createAssetStore>, 'getMetadata' | 'openContent'>;
type Recordings = {
  archive(meetingId: string): RecordingArchive;
  playbackTimeline?(meetingId: string, meetingStartedAt: number): RecordingPlaybackSpan[];
  wavParts(meetingId: string): Iterable<Buffer>;
};
type ReadQuestions = (meetingId: string) => ArchiveQuestion[];

interface ArchiveFile {
  path: string;
  size: number;
  sha256: string;
}

interface ArchiveAssetFile extends ArchiveFile {
  assetId: string;
  name: string;
  uses: AssetPurpose[];
}

interface MissingAsset {
  kind: 'asset';
  assetId: string;
  name: string | null;
  uses: AssetPurpose[];
  reason: string;
}

type ArchiveIssue = { kind: string; label?: string; reason: string };

const workbookPath = '会议资料.xlsx';
const recordingPath = 'recording.wav';
const transcriptPath = '逐字稿.txt';
const timedCaptionsPath = '带时间字幕.srt';
const minutesPath = '课堂纪要.md';
const missingOriginal = '原件不存在或无法读取';
const mismatchedOriginal = '原件大小或 SHA-256 校验不符';
const blankDigest = '0'.repeat(64);
const maxFilenameBytes = 255;
const recordingScanBatchBytes = 2 * 1024 * 1024;
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function archiveAssetPath(name: string, index: number) {
  const sanitized = name.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069/\\<>:"|?*]/gu, '_').trim().replace(/[. ]+$/u, '') || '原件';
  const prefix = String(index + 1) + '-';
  const budget = maxFilenameBytes - Buffer.byteLength(prefix);
  if (Buffer.byteLength(sanitized) <= budget) return 'assets/' + prefix + sanitized;

  const extension = extname(sanitized).slice(0, 12);
  let remaining = budget - Buffer.byteLength(extension);
  let stem = '';
  for (const character of sanitized) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    stem += character;
  }
  return 'assets/' + prefix + stem + extension;
}

function assetUses(record: MeetingArchiveRecord) {
  const references = new Map<string, Set<AssetPurpose>>();
  function add(id: string, purpose: AssetPurpose) {
    const uses = references.get(id);
    if (uses) uses.add(purpose);
    else references.set(id, new Set([purpose]));
  }

  for (const layout of Object.values(record.layouts)) {
    for (const id of layout.courseQueue) add(id, 'course');
    if (layout.background.assetId) add(layout.background.assetId, 'background');
  }

  return references;
}

function missingAsset({ id, name, uses }: MeetingArchiveAsset, reason: string): MissingAsset {
  return { kind: 'asset', assetId: id, name, uses, reason };
}

function planAsset({ id, name, size, available, uses }: MeetingArchiveAsset, index: number): ArchiveAssetFile | null {
  if (!available || name === null || size === null || !Number.isSafeInteger(size) || size <= 0 || size > maxAssetBytes) return null;
  return { assetId: id, name, uses, path: archiveAssetPath(name, index), size, sha256: blankDigest };
}

function archiveIssues(detail: MeetingArchiveDetail, missing: MissingAsset[],
  supported: { transcript: boolean; minutes: boolean }): ArchiveIssue[] {
  const { recording, transcript, minutes } = detail;
  const recordingIssue = !recording?.byteLength ? '未保存会议录音'
    : recording.availability === 'partial' ? '录音有缺段，见资料清单' : null;
  return [
    ...archiveMissingMaterials.flatMap<ArchiveIssue>(material => {
      if (material.kind === 'minutes') {
        const reason = minutes ? archiveMinutesIssue(minutes) : supported.minutes ? '本场未保存课堂纪要。' : '未接入';
        return reason ? [{ ...material, reason }] : [];
      }
      if (material.kind === 'timed-captions') {
        const reason = transcript?.segments.length
          ? (transcript.incomplete ? '字幕有中断，仅包含已定稿内容' : null)
          : !supported.transcript ? '未接入'
            : transcript?.incomplete ? '字幕有中断，未保存带时间字幕' : '未保存带时间字幕';
        return reason ? [{ ...material, reason }] : [];
      }
      if (!supported.transcript) return [{ ...material, reason: '未接入' }];
      if (transcript?.incomplete) return [{ ...material, reason: '转写有中断，仅包含已定稿内容' }];
      return transcript?.segments.length ? [] : [{ ...material, reason: '未保存逐字稿' }];
    }),
    ...(recordingIssue ? [{ kind: 'recording' as const, label: '会议录音', reason: recordingIssue }] : []),
    ...missing.map(item => ({ kind: 'asset', label: item.name ?? '课件原件', reason: item.reason })),
  ];
}

function archiveWorkbook(detail: MeetingArchiveDetail, files: ArchiveFile[], missing: MissingAsset[],
  questions: ArchiveQuestion[], supported: { transcript: boolean; minutes: boolean }) {
  const { meeting, recording, transcript, minutes } = detail;
  const date = (value: number | null) => value === null ? '' : new Date(value).toLocaleString('zh-CN');
  const issues = archiveIssues(detail, missing, supported);
  const infoRows: SheetCell[][] = [
    ['字段', '内容'],
    ['主题', meeting.topic],
    ['演讲人', meeting.speaker],
    ['开始时间', date(meeting.startedAt)],
    ['结束时间', date(meeting.endedAt)],
    ['录音', recording?.byteLength ? (recording.availability === 'partial' ? '有缺段' : '已保存') : '未保存'],
    ['逐字稿', transcript?.segments.length ?? 0],
    ['课堂纪要版本', minutes?.version?.revision ?? ''],
  ];
  const questionRows: SheetCell[][] = [['序号', '时间', '提问'],
    ...questions.map(question => [question.sequence, date(question.createdAt), question.text])];
  const fileRows: SheetCell[][] = [['文件', '大小（字节）', 'SHA-256', '说明'],
    ...files.map(file => [file.path, file.size, file.sha256, '']),
    ...issues.map(issue => [issue.label ?? issue.kind, '', '', issue.reason])];
  return xlsxWorkbook([
    { name: '会议信息', rows: infoRows },
    { name: '提问记录', rows: questionRows },
    { name: '资料清单', rows: fileRows },
  ]);
}

function archiveFile(path: string, content: string | Buffer) {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return { bytes, file: { path, size: bytes.length, sha256: checksum(bytes) } };
}

function formatSrt(segments: CaptionTranscript['segments']) {
  const cues = segments.map(({ startMs, endMs, text }, index) => {
    const times = formatCaptionTime(startMs, ',') + ' --> ' + formatCaptionTime(endMs, ',');
    const payload = text.replace(/\r\n?/g, '\n').split('\n').filter(line => line.trim()).join('\n');
    return (index + 1) + '\n' + times + '\n' + payload;
  });
  return cues.join('\n\n') + '\n';
}

function prepareExport(detail: MeetingArchiveDetail, supported: { transcript: boolean; minutes: boolean },
  readQuestions?: ReadQuestions) {
  const planned = detail.assets.map((asset, index) => ({ asset, entry: planAsset(asset, index) }));
  const recordingSize = detail.recording?.byteLength ?? 0;
  const materials = [];
  const segments = detail.transcript?.segments;
  if (segments?.length) {
    materials.push(archiveFile(transcriptPath, segments.map(segment => segment.text).join('\n') + '\n'));
    materials.push(archiveFile(timedCaptionsPath, formatSrt(segments)));
  }
  if (detail.minutes?.version) materials.push(archiveFile(minutesPath, minutesNarrativeText(detail.minutes.version)));
  const questions = readQuestions ? readQuestions(detail.meeting.id)
    .map(({ sequence, text, createdAt }) => ({ sequence, text, createdAt })) : [];
  const possibleFiles = [
    ...materials.map(({ file }) => file),
    ...planned.flatMap(({ entry }) => entry ? [entry] : []),
    ...(recordingSize ? [{ path: recordingPath, size: recordingSize, sha256: blankDigest }] : []),
    { path: workbookPath, size: 0, sha256: blankDigest },
  ];
  const upperWorkbook = archiveWorkbook(detail, possibleFiles,
    detail.assets.map(asset => missingAsset(asset, mismatchedOriginal)), questions, supported);
  // Budget both outcomes for each file so a late missing file cannot overflow the ZIP32 offsets.
  if (!fitsZip32([...possibleFiles.slice(0, -1), { path: workbookPath, size: upperWorkbook.length }])) {
    throw new MeetingStoreError(413, 'ARCHIVE_TOO_LARGE', '本场资料达到或超过单个 ZIP 的 4 GiB 上限。');
  }
  return { materials, planned, recordingSize, questions };
}

async function measureRecording(parts: Iterable<Buffer>, size: number, isCancelled: () => boolean) {
  const hash = createHash('sha256');
  let length = 0;
  let checksum = 0;
  let yieldAfter = recordingScanBatchBytes;
  for (const bytes of parts) {
    length += bytes.length;
    if (length > size) throw new Error('录音长度校验失败。');
    hash.update(bytes);
    checksum = crc32(bytes, checksum);
    if (length >= yieldAfter) {
      await setImmediate();
      if (isCancelled()) throw new Error('录音导出已取消。');
      yieldAfter = length + recordingScanBatchBytes;
    }
  }
  if (length !== size) throw new Error('录音长度校验失败。');
  return { checksum, sha256: hash.digest('hex') };
}

function* verifyRecording(parts: Iterable<Buffer>, sha256: string) {
  const hash = createHash('sha256');
  for (const bytes of parts) {
    hash.update(bytes);
    yield bytes;
  }
  if (hash.digest('hex') !== sha256) throw new Error('录音导出校验失败。');
}

async function readOriginal(assets: Assets, entry: ArchiveAssetFile): Promise<{ bytes: Buffer; sha256: string } | { reason: string }> {
  try {
    const content = await assets.openContent(entry.assetId);
    if (!content) return { reason: missingOriginal };
    try {
      if (content.asset.size !== entry.size) return { reason: mismatchedOriginal };
      const bytes = Buffer.alloc(entry.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await content.file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return { reason: mismatchedOriginal };
        offset += bytesRead;
      }
      const sha256 = checksum(bytes);
      const stat = await content.file.stat();
      if (stat.size !== bytes.length || sha256 !== content.asset.checksum) return { reason: mismatchedOriginal };
      return { bytes, sha256 };
    } finally {
      await content.file.close();
    }
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).errno === 'number') return { reason: missingOriginal };
    throw error;
  }
}

export function createMeetingArchiveService(assets: Assets, recordings?: Recordings,
  readTranscript?: (meetingId: string) => CaptionTranscript | undefined,
  readMinutes?: (meetingId: string) => MeetingMinutes | undefined,
  readQuestions?: ReadQuestions) {
  const supported = { transcript: !!readTranscript, minutes: !!readMinutes };
  return {
    describe(record: MeetingArchiveRecord, { includePlaybackTimeline = true } = {}): MeetingArchiveDetail {
      const { meeting, canDelete } = record;
      const transcript = readTranscript?.(meeting.id);
      const minutes = readMinutes?.(meeting.id);
      const recording = recordings?.archive(meeting.id);
      const playbackTimeline = includePlaybackTimeline && recording?.byteLength && transcript?.segments.length &&
        meeting.startedAt !== null ? recordings?.playbackTimeline?.(meeting.id, meeting.startedAt) : undefined;
      return {
        meeting,
        canDelete,
        ...(recording ? { recording } : {}),
        ...(playbackTimeline?.length ? { playbackTimeline } : {}),
        ...(transcript ? { transcript } : {}),
        ...(minutes && (minutes.enabled || minutes.status !== 'idle' || minutes.version) ? { minutes } : {}),
        assets: Array.from(assetUses(record), ([id, uses]) => {
          const metadata = assets.getMetadata(id);
          return {
            id, name: metadata?.name ?? null, kind: metadata?.kind ?? null, size: metadata?.size ?? null,
            available: metadata?.available ?? false, uses: [...uses],
          };
        }),
      };
    },

    checkExport(detail: MeetingArchiveDetail) {
      prepareExport(detail, supported, readQuestions);
    },

    exportZip(detail: MeetingArchiveDetail) {
      const { materials, planned, recordingSize, questions } = prepareExport(detail, supported, readQuestions);
      async function* entries() {
        const files: ArchiveFile[] = [];
        const missing: MissingAsset[] = [];
        for (const { file, bytes } of materials) {
          files.push(file);
          yield { path: file.path, bytes };
        }
        for (const { asset, entry } of planned) {
          if (!entry) {
            missing.push(missingAsset(asset, missingOriginal));
            continue;
          }
          const content = await readOriginal(assets, entry);
          if ('reason' in content) {
            missing.push(missingAsset(asset, content.reason));
            continue;
          }
          const file = { ...entry, sha256: content.sha256 };
          files.push(file);
          yield { path: entry.path, bytes: content.bytes };
        }
        if (recordingSize) {
          if (!recordings) throw new Error('录音暂时不可读取。');
          const { id } = detail.meeting;
          const measured = await measureRecording(recordings.wavParts(id), recordingSize, () => stream.destroyed);
          files.push({ path: recordingPath, size: recordingSize, sha256: measured.sha256 });
          yield {
            path: recordingPath, size: recordingSize, checksum: measured.checksum,
            parts: verifyRecording(recordings.wavParts(id), measured.sha256),
          };
        }
        const workbook = archiveWorkbook(detail, files, missing, questions, supported);
        files.push({ path: workbookPath, size: workbook.length, sha256: checksum(workbook) });
        yield { path: workbookPath, bytes: workbook };
      }

      const stream = zipStream(entries(), detail.meeting.endedAt);
      return stream;
    },
  };
}
