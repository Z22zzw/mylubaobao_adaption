import type { BotAnswerResult, InteractionDisplay, InteractionQuestion, InteractionRaise } from '../../../contracts/interaction.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import {
  botVoiceIntentLabel, parseBotVoiceCommand, resolveBotVoiceCommand, type BotVoiceIntent,
} from '../../../contracts/bot-voice-command.ts';

export type VoiceCommandState = NonNullable<InteractionDisplay['voiceCommand']>['state'];
export type VoiceCommandDisplay = NonNullable<InteractionDisplay['voiceCommand']>;

/** 唤醒词别名：按 ASR 常见同音误差收，不做泛化的「宝宝」，避免误唤醒。 */
export const voiceWakeAliases = ['鲁班宝宝', '鲁宝宝', '卢宝宝', '陆宝宝', '路宝宝', '鹿宝宝', '小鲁', '学伴'] as const;

const stripAll = /[\s，。！？、,.!?；;：:"'“”‘’（）()【】\[\]《》<>~～—\-…]/g;
const cancelPattern = /^(?:取消|算了|不用了?|没事了?|退出|结束)$/;

export function compactSpeech(text: string): string {
  return String(text ?? '').replace(stripAll, '');
}

/**
 * 检测一句话是否以唤醒词开头。只认句首（去标点空白后），避免老师讲课中顺口提到「鲁宝宝」被当成命令。
 * 返回唤醒词与剩余命令文本（均已压缩标点）。
 */
export function detectVoiceWake(text: string): { alias: string; rest: string } | null {
  const compact = compactSpeech(text);
  for (const alias of voiceWakeAliases) {
    if (compact.startsWith(alias)) return { alias, rest: compact.slice(alias.length) };
  }
  return null;
}

export type VoiceWakeDeps = {
  readMeeting: (id: string) => { phase: MeetingPhase } | null;
  readQuestions: (id: string) => InteractionQuestion[];
  readRaises: (id: string) => InteractionRaise[];
  latestOwnQuestion: (id: string, participantId: string) => InteractionQuestion | null;
  questionOwner: (id: string, questionId: string) => string | null;
  answeredRaise: (id: string, participantId: string) => boolean;
  replyToQuestion: (meetingId: string, questionId: string) => Promise<BotAnswerResult>;
  log?: (event: string, detail: Record<string, unknown>) => void;
  now?: () => number;
  /** 「鲁宝宝」后等待下一句命令的时长；测试可调小。 */
  collectMs?: number;
  /** 非 listening 提示的展示时长。 */
  noticeTtlMs?: number;
};

type MeetingState = {
  collectingUntil: number | null;
  display: VoiceCommandDisplay | null;
  displayUntil: number;
  busy: boolean;
  /** 当前句是否已被判定为命令句（partial 阶段隐藏，定稿时再决定是否落库）。 */
  suppressedPartial: boolean;
};

export function createVoiceWakeService(deps: VoiceWakeDeps) {
  const now = deps.now ?? Date.now;
  const collectMs = deps.collectMs ?? 8_000;
  const noticeTtlMs = deps.noticeTtlMs ?? 8_000;
  const states = new Map<string, MeetingState>();
  let closed = false;

  function stateOf(id: string): MeetingState {
    let state = states.get(id);
    if (!state) {
      state = { collectingUntil: null, display: null, displayUntil: 0, busy: false, suppressedPartial: false };
      states.set(id, state);
    }
    return state;
  }

  function setDisplay(id: string, display: Omit<VoiceCommandDisplay, 'at'>, ttlMs = noticeTtlMs) {
    const state = stateOf(id);
    const at = now();
    state.display = { ...display, at };
    state.displayUntil = at + ttlMs;
  }

  function clearTransient(state: MeetingState) {
    state.collectingUntil = null;
    state.display = null;
    state.displayUntil = 0;
    state.suppressedPartial = false;
  }

  function running(id: string) {
    const meeting = deps.readMeeting(id);
    return !!meeting && meeting.phase === 'running';
  }

  function log(event: string, detail: Record<string, unknown>) {
    deps.log?.(event, detail);
  }

  async function runCommand(id: string, intent: BotVoiceIntent) {
    const state = stateOf(id);
    if (intent.kind === 'none') {
      setDisplay(id, { state: 'none', message: '未匹配到指令，请说「回答张三的问题」「回答第 2 条提问」或「回答举手的同学」。' }, noticeTtlMs);
      log('voice_wake_unmatched', { meetingId: id });
      return;
    }
    if (state.busy) {
      setDisplay(id, { state: 'error', text: botVoiceIntentLabel(intent), message: '鲁宝宝正在回答上一个问题，请稍候。' }, 5_000);
      return;
    }
    let resolution: ReturnType<typeof resolveBotVoiceCommand>;
    try {
      resolution = resolveBotVoiceCommand(intent, { questions: deps.readQuestions(id), raises: deps.readRaises(id) });
    } catch (error) {
      setDisplay(id, { state: 'error', message: error instanceof Error ? error.message : '暂时无法读取提问。' }, noticeTtlMs);
      return;
    }
    if (resolution.kind === 'none' || resolution.kind === 'ambiguous') {
      setDisplay(id, { state: 'none', text: botVoiceIntentLabel(intent), message: resolution.message }, noticeTtlMs);
      log('voice_wake_unresolved', { meetingId: id, kind: resolution.kind });
      return;
    }
    let questionId: string;
    let owner: string | null = null;
    if (resolution.kind === 'question') {
      questionId = resolution.questionId;
    } else {
      let latest: InteractionQuestion | null = null;
      try {
        latest = deps.latestOwnQuestion(id, resolution.participantId);
      } catch { /* 读取失败按无提问处理 */ }
      if (!latest) {
        setDisplay(id, { state: 'none', text: resolution.label, message: '这位举手同学还没有提问，鲁宝宝不会凭空编造问题。' }, noticeTtlMs);
        log('voice_wake_raiser_without_question', { meetingId: id, participantId: resolution.participantId });
        return;
      }
      questionId = latest.id;
      owner = resolution.participantId;
    }
    setDisplay(id, { state: 'command', text: resolution.label, message: '已识别，正在请鲁宝宝回答…' }, 5_000);
    state.busy = true;
    try {
      const result = await deps.replyToQuestion(id, questionId);
      if (closed) return;
      if (result.status === 'failed') {
        setDisplay(id, { state: 'error', text: resolution.label, message: result.error ?? '鲁宝宝暂时没能回答。' }, noticeTtlMs);
        log('voice_wake_answer_failed', { meetingId: id, questionId, reason: result.error ?? '' });
        return;
      }
      let raiser: string | null = owner;
      if (!raiser) {
        try { raiser = deps.questionOwner(id, questionId); } catch { raiser = null; }
      }
      if (raiser) {
        try { deps.answeredRaise(id, raiser); } catch { /* 标记失败不影响已生成回复 */ }
      }
      setDisplay(id, {
        state: 'answered', text: resolution.label,
        message: result.status === 'existing' ? '鲁宝宝已回复过这条提问' : '已请鲁宝宝回答',
      }, noticeTtlMs);
      log('voice_wake_answered', { meetingId: id, questionId, status: result.status, trigger: 'voice' });
    } catch (error) {
      if (closed) return;
      setDisplay(id, {
        state: 'error', text: resolution.label,
        message: error instanceof Error ? error.message : '鲁宝宝暂时没能回答。',
      }, noticeTtlMs);
      log('voice_wake_answer_failed', { meetingId: id, questionId, reason: error instanceof Error ? error.message : String(error) });
    } finally {
      state.busy = false;
    }
  }

  function handleWake(id: string, rest: string): boolean {
    const state = stateOf(id);
    if (!rest) {
      // 只喊了唤醒词：进入 8 秒收集态，等待下一句命令。
      const until = now() + collectMs;
      state.collectingUntil = until;
      setDisplay(id, { state: 'listening', message: '我在听…' }, collectMs);
      log('voice_wake_listening', { meetingId: id });
      return true;
    }
    if (cancelPattern.test(rest)) {
      state.collectingUntil = null;
      setDisplay(id, { state: 'none', message: '已取消。' }, 3_000);
      return true;
    }
    state.collectingUntil = null;
    void runCommand(id, parseBotVoiceCommand(rest));
    return true;
  }

  return {
    /** 字幕 partial：若命中唤醒词/处于收集态，隐藏该句实时字幕（false 表示拦截）。 */
    suppressPartial(meetingId: string, text: string): boolean {
      if (closed || !running(meetingId)) return false;
      const state = stateOf(meetingId);
      const wake = detectVoiceWake(text);
      if (wake) {
        state.suppressedPartial = true;
        if (!wake.rest) {
          const until = Math.max(state.collectingUntil ?? 0, now() + collectMs);
          state.collectingUntil = until;
          setDisplay(meetingId, { state: 'listening', message: '我在听…' }, Math.max(1_000, until - now()));
        }
        return true;
      }
      if (state.collectingUntil !== null && now() <= state.collectingUntil) {
        state.suppressedPartial = true;
        return true;
      }
      state.suppressedPartial = false;
      return false;
    },

    /** 字幕定稿：命令句不落字幕/不进纪要/不纠错（true 表示拦截）。非命令句照常落库。 */
    suppressFinal(meetingId: string, text: string): boolean {
      if (closed || !running(meetingId)) return false;
      const state = stateOf(meetingId);
      const wake = detectVoiceWake(text);
      if (wake) {
        state.suppressedPartial = false;
        return handleWake(meetingId, wake.rest);
      }
      if (state.collectingUntil !== null && now() <= state.collectingUntil) {
        state.collectingUntil = null;
        state.suppressedPartial = false;
        const compact = compactSpeech(text);
        if (!compact) return true;
        if (cancelPattern.test(compact)) {
          setDisplay(meetingId, { state: 'none', message: '已取消。' }, 3_000);
          return true;
        }
        const intent = parseBotVoiceCommand(compact);
        if (intent.kind !== 'none') {
          void runCommand(meetingId, intent);
          return true;
        }
        // 未匹配到指令：不吞掉老师正常讲解，定稿照常落库，只提示一次。
        setDisplay(meetingId, {
          state: 'none',
          message: '未匹配到指令，请说「回答张三的问题」「回答第 2 条提问」或「回答举手的同学」。',
        }, noticeTtlMs);
        log('voice_wake_unmatched', { meetingId });
        return false;
      }
      state.suppressedPartial = false;
      return false;
    },

    /** 当前可展示的语音唤醒状态（超时自动消失）；无则返回 undefined。 */
    display(meetingId: string): VoiceCommandDisplay | undefined {
      const state = states.get(meetingId);
      if (!state?.display) return undefined;
      if (now() > state.displayUntil) {
        state.display = null;
        if (state.collectingUntil !== null && now() > state.collectingUntil) state.collectingUntil = null;
        return undefined;
      }
      return state.display;
    },

    phaseChanged(meetingId: string, phase: MeetingPhase) {
      if (phase === 'running') return;
      const state = states.get(meetingId);
      if (state) clearTransient(state);
    },

    forgetMeeting(meetingId: string) {
      states.delete(meetingId);
    },

    shutdown() {
      closed = true;
      states.clear();
    },
  };
}

export type VoiceWakeService = ReturnType<typeof createVoiceWakeService>;
