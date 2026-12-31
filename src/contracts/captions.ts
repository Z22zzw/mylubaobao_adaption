export const captionLimits = {
  sampleRate: 16_000,
  frameMs: 100,
  /** 采集端分帧大小（100ms@16k/16bit = 3200B）：决定实时字幕的采集与识别粒度。 */
  maxFrameBytes: 3_200,
  /**
   * 单次上传分段上限：客户端按 RTT 聚合 200~500ms 一批（500ms=16000B）并发上传，
   * 避免云端高延迟链路下 100ms 小帧逐帧串行导致积压。帧时长按字节数换算，不写死 100ms。
   */
  maxUploadFrameBytes: 32_000,
  continuityToleranceMs: 3,
  // 单次可接受的不连续上限。自动重连最长会退到 30s 一档，断网几分钟后接回来也必须能续上，
  // 否则一次长断网就会把整场字幕判死；真实缺口照实记入 gaps 并把逐字稿标为不完整。
  maxDiscontinuityMs: 120_000,
  // 与录音租约同步放宽：字幕同样要在切网、换屏、系统卡顿时撑住，不因几十秒抖动中断。
  leaseMs: 60_000,
} as const;

export const captionSettingsPath = '/api/settings/captions';
export type CaptionSource = 'native' | 'qwen';
export type CaptionPreferences = { source: CaptionSource };
export type CaptionSettings = CaptionPreferences & {
  qwenCredential: 'configured' | 'missing' | 'unavailable';
  active: boolean;
};

export function formatCaptionTime(milliseconds: number, separator: '.' | ',' = '.'): string {
  const seconds = Math.floor(milliseconds / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const clock = [hours, minutes % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
  return clock + separator + String(milliseconds % 1_000).padStart(3, '0');
}

export interface CaptionSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  /**
   * 中间字幕的稳定前缀长度（UTF-16 单元）：该位置之前的内容已被识别器锁定，
   * 位置之后仍可能被后续 partial 覆写。定稿段不带此字段。
   */
  stablePrefixLen?: number;
}

export interface CaptionState {
  meetingId: string;
  status: 'idle' | 'starting' | 'active' | 'finishing' | 'stopped' | 'error';
  owned: boolean;
  sessionId: string | null;
  partial: CaptionSegment | null;
  final: CaptionSegment | null;
  revision: number;
  error: string | null;
  serverTime: number;
}

export interface CaptionTranscript {
  segments: CaptionSegment[];
  incomplete: boolean;
}

export interface ParticipantCaptions {
  revision: number;
  partial: string | null;
  final: string | null;
}

