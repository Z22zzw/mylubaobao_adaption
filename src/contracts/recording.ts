import type { MeetingPhase } from './meeting.ts';

export const recordingLimits = {
  sampleRate: 16_000,
  bytesPerSample: 2,
  inputStallMs: 5_000,
  maxChunkBytes: 64_000,
  // 租约决定「心跳断多久才算失去控制权」。原来 15s 太紧：切换 Wi-Fi、投屏换输出设备、
  // 系统短暂卡顿都会让心跳停 10–20s，于是录音被误判为失效。演示要求电脑开着就别断，
  // 因此放宽到 60s：短暂抖动一律续上，只有真的超过一分钟没心跳才交回人工。
  leaseMs: 60_000,
} as const;

export interface RecordingStatus {
  meetingId: string;
  phase: MeetingPhase;
  status: 'idle' | 'recording' | 'paused' | 'stopped' | 'interrupted';
  owned: boolean;
  generation: number | null;
  nextSequence: number;
  serverTime: number;
  leaseUntil: number | null;
  savedMs: number;
}

export interface RecordingGap {
  startedAt: number;
  endedAt: number;
  reason: 'paused' | 'interrupted' | 'unconfirmed-tail';
}

export interface RecordingPlaybackSpan {
  playbackStartFrame: number;
  playbackEndFrame: number;
  meetingStartMs: number;
}

export interface RecordingArchive {
  byteLength: number;
  durationMs: number;
  startedAt: number | null;
  endedAt: number | null;
  gaps: RecordingGap[];
  availability: 'none' | 'complete' | 'partial';
}
