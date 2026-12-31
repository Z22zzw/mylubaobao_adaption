import type { DanmakuMessage, DanmakuPlayback, DanmakuSpeed, DanmakuSpeeds } from '../../../contracts/interaction.ts';
import type { Surface } from '../../../contracts/layout.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { InteractionError } from './interaction-store.ts';

type Track = { messages: DanmakuMessage[]; durationMs: number; elapsedMs: number };
type Sender = { lastSentAt: number; receipts: Map<string, DanmakuMessage> };
type Session = {
  meetingId: string;
  paused: boolean;
  advancedAt: number;
  sequence: number;
  /** 上一条学伴 / 欢迎系统弹幕的入队时间；独立 2 秒节流，不占用户 3 秒限频与回执。 */
  lastSystemAt: number;
  senders: Map<string, Sender>;
  tracks: Record<Surface, Track>;
};

const duration = { slow: 22_000, normal: 14_000, fast: 8_000 } satisfies Record<DanmakuSpeed, number>;
const surfaces = ['display', 'mobile'] as const;
const maxPending = 50;
const maxPerMeeting = 10_000;
const maxTextLength = 80;
const sendIntervalMs = 3_000;
const systemIntervalMs = 2_000;

function singleLine(value: unknown) {
  if (typeof value !== 'string' || value.length > maxTextLength * 2 || !value.trim() ||
      Array.from(value).length > maxTextLength || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) || Buffer.from(value).toString() !== value) {
    throw new InteractionError(400, 'DANMAKU_INVALID_TEXT', `请输入 1–${maxTextLength} 个字符的单行弹幕。`);
  }
  return value;
}

function newTrack(): Track {
  return { messages: [], durationMs: duration.normal, elapsedMs: 0 };
}

function advance(session: Session, at: number) {
  const elapsed = at - session.advancedAt;
  session.advancedAt = at;
  if (session.paused || elapsed <= 0) return;
  for (const track of Object.values(session.tracks)) {
    if (!track.messages.length) continue;
    const total = track.elapsedMs + elapsed;
    const completed = Math.min(track.messages.length, Math.floor(total / track.durationMs));
    if (completed) track.messages.splice(0, completed);
    track.elapsedMs = track.messages.length ? total - completed * track.durationMs : 0;
  }
}

function applySpeeds(session: Session, speeds: DanmakuSpeeds) {
  for (const surface of surfaces) {
    const track = session.tracks[surface];
    const nextDuration = duration[speeds[surface]];
    if (track.durationMs === nextDuration) continue;
    track.elapsedMs *= nextDuration / track.durationMs;
    track.durationMs = nextDuration;
  }
}

export function createDanmakuQueue(now: () => number = () => performance.now()) {
  let active: Session | undefined;

  return {
    transition(meetingId: string, phase: Exclude<MeetingPhase, 'draft'>) {
      if (phase === 'ended') {
        if (active?.meetingId === meetingId) active = undefined;
        return;
      }
      const at = now();
      const paused = phase === 'paused';
      if (active?.meetingId === meetingId) {
        advance(active, at);
        active.paused = paused;
        return;
      }
      active = { meetingId, paused, advancedAt: at, sequence: 0, lastSystemAt: Number.NEGATIVE_INFINITY, senders: new Map(), tracks: { display: newTrack(), mobile: newTrack() } };
    },

    read(meetingId: string, surface: Surface, speeds: DanmakuSpeeds): DanmakuPlayback | null {
      if (active?.meetingId !== meetingId) return null;
      advance(active, now());
      applySpeeds(active, speeds);
      const { messages: [message], durationMs, elapsedMs } = active.tracks[surface];
      return message ? { message, durationMs, elapsedMs, paused: active.paused } : null;
    },

    submit(meetingId: string, participantId: string, clientMessageId: string, value: unknown, speeds: DanmakuSpeeds): DanmakuMessage {
      if (active?.meetingId !== meetingId) throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      const text = singleLine(value);
      // 课间休息不接收弹幕写入（含幂等重试），上课后再发送。
      if (active.paused) {
        throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再发送弹幕。');
      }
      const sender = active.senders.get(participantId);
      const previous = sender?.receipts.get(clientMessageId);
      if (previous) {
        if (previous.text !== text) throw new InteractionError(409, 'DANMAKU_CONFLICT', '该弹幕编号已用于其他内容。');
        return previous;
      }
      const at = now();
      if (sender && at - sender.lastSentAt < sendIntervalMs) {
        throw new InteractionError(429, 'DANMAKU_RATE_LIMIT', '每人每 3 秒可发送一条弹幕，请稍后重试。');
      }
      if (active.sequence >= maxPerMeeting) throw new InteractionError(409, 'DANMAKU_LIMIT', '本场弹幕已达到上限。');
      advance(active, at);
      applySpeeds(active, speeds);
      if (Object.values(active.tracks).some(track => track.messages.length >= maxPending)) {
        throw new InteractionError(429, 'DANMAKU_QUEUE_FULL', '当前待播弹幕已满，请稍后重试。');
      }
      const message = { sequence: ++active.sequence, text };
      const receipts = sender?.receipts ?? new Map<string, DanmakuMessage>();
      receipts.set(clientMessageId, message);
      active.senders.set(participantId, { lastSentAt: at, receipts });
      for (const track of Object.values(active.tracks)) track.messages.push(message);
      return message;
    },

    /**
     * 系统弹幕（学伴回复 / 入场欢迎）：只进讲台轨道，独立 2 秒节流；课间 / 未开始 / 结束不接收。
     * 超长自动截断到 60 字；同一时刻多个系统消息只保留第一条，避免刷屏。
     */
    enqueueSystem(meetingId: string, text: string, kind: 'reply' | 'welcome'): boolean {
      if (active?.meetingId !== meetingId || active.paused) return false;
      const clean = Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 60).join('');
      if (!clean) return false;
      const at = now();
      advance(active, at);
      if (at - active.lastSystemAt < systemIntervalMs) return false;
      const track = active.tracks.display;
      if (track.messages.length >= maxPending) return false;
      const message: DanmakuMessage = { sequence: ++active.sequence, text: clean, system: kind };
      active.lastSystemAt = at;
      track.messages.push(message);
      return true;
    },
  };
}
