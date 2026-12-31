import type { AssetKind, AssetPurpose } from './assets.ts';
import type { CaptionTranscript } from './captions.ts';
import type { InteractionQuestion } from './interaction.ts';
import type { MeetingMinutes } from './meeting-minutes.ts';
import type { MeetingSnapshot, MeetingSummary } from './meeting.ts';
import type { RecordingArchive, RecordingPlaybackSpan } from './recording.ts';

export const archiveMissingMaterials = [
  { kind: 'transcript', label: '逐字稿' },
  { kind: 'timed-captions', label: '带时间字幕' },
  { kind: 'minutes', label: '课堂纪要' },
] as const;

export type ArchiveQuestion = Pick<InteractionQuestion, 'sequence' | 'text' | 'createdAt'> & {
  /** 学伴对该提问的已完成回复（导出 / 归档附带，ai 标识不冒充真人）。 */
  botReply?: { authorName: string; text: string; ai: true };
};

export interface MeetingArchiveRecord {
  meeting: MeetingSummary;
  canDelete: boolean;
  layouts: MeetingSnapshot['layouts'];
}

export interface MeetingArchiveAsset {
  id: string;
  name: string | null;
  size: number | null;
  kind: AssetKind | null;
  available: boolean;
  uses: AssetPurpose[];
}

export interface MeetingArchiveDetail {
  meeting: MeetingSummary;
  canDelete: boolean;
  assets: MeetingArchiveAsset[];
  recording?: RecordingArchive;
  playbackTimeline?: RecordingPlaybackSpan[];
  transcript?: CaptionTranscript;
  minutes?: MeetingMinutes;
}

export function archiveMinutesIssue(minutes: MeetingMinutes): string | null {
  const { status, version } = minutes;
  let issue: string | null = null;
  if (status === 'error') {
    issue = version ? '最终版课堂纪要生成失败，保留上一版。' : '课堂纪要生成失败。';
  } else if (status === 'empty') {
    issue = '本场没有可用于生成课堂纪要的定稿字幕。';
  } else if (status === 'finalizing' || status === 'updating') {
    issue = version ? '正在生成课堂纪要，当前为上一版。' : '正在生成课堂纪要。';
  } else if (status === 'waiting' && minutes.enabled) {
    issue = version ? '正在等待生成最终版课堂纪要，当前为上一版。' : '正在等待生成课堂纪要。';
  } else if (!version) {
    issue = '本场未保存课堂纪要。';
  } else if (version.kind !== 'final') {
    issue = '最终版课堂纪要尚未保存，当前为课中版本。';
  }
  if (version?.transcriptIncomplete) {
    const sourceIssue = '逐字稿有中断，纪要仅覆盖已保存的定稿字幕。';
    return issue ? `${issue} ${sourceIssue}` : sourceIssue;
  }
  return issue;
}
