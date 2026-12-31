import { createHash } from 'node:crypto';
import {
  agentVoiceLimits, type AgentVoiceState, type AgentVoiceUtterance,
} from '../../../contracts/agent-voice.ts';
import { chatLimits } from '../../../contracts/chat.ts';
import type { NativeCaptionResult, NativeCaptionSession } from '../../adapters/asr/native-caption-adapter.ts';

type Dependencies = {
  openNative: (
    onResult: (result: NativeCaptionResult) => void,
    onError: (error: Error) => void,
    signal?: AbortSignal,
  ) => Promise<NativeCaptionSession>;
  assertCanStart?: (id: string) => void;
  idleMs?: number;
};

type PendingFrame = { sequence: number; digest: string; written: Promise<void> };
type Session = {
  id: string;
  controller: AbortController;
  opening?: Promise<AgentVoiceState>;
  native: NativeCaptionSession | null;
  timer?: ReturnType<typeof setTimeout>;
  nextFrame: number;
  receipts: Map<number, string>;
  pending: PendingFrame | null;
  partial: string | null;
  partialEndMs: number;
  finals: AgentVoiceUtterance[];
  finalEndMs: number;
  nextUtterance: number;
};

const defaultIdleMs = 15_000;
const openTimeoutMs = 46_000;
const frameTimeoutMs = 5_000;
const frameHistorySize = 64;
const utteranceHistorySize = 32;
const closedHistorySize = 128;

export class AgentVoiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AgentVoiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function sessionClosed() {
  return new AgentVoiceError(409, 'AGENT_VOICE_SESSION', '语音会话已关闭，请重新开启语音。');
}

function nativeFailure(starting: boolean) {
  return starting
    ? new AgentVoiceError(503, 'AGENT_VOICE_ASR_UNAVAILABLE', '无法开启本机语音识别，请检查 macOS 26 与普通话识别资源后重试。')
    : new AgentVoiceError(503, 'AGENT_VOICE_ASR_FAILED', '本机语音识别已中断，请重新开启语音。');
}

function waitFor<T>(work: Promise<T>, signal: AbortSignal, milliseconds: number) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(limit.reason);
    limit.addEventListener('abort', cancel, { once: true });
    if (limit.aborted) cancel();
    void work.then(value => {
      limit.removeEventListener('abort', cancel);
      resolve(value);
    }, error => {
      limit.removeEventListener('abort', cancel);
      reject(error);
    });
  });
}

function snapshot(session: Session): AgentVoiceState {
  return { sessionId: session.id, partial: session.partial, finals: [...session.finals] };
}

export function createAgentVoiceSession({ openNative, assertCanStart, idleMs = defaultIdleMs }: Dependencies) {
  const stopped = new Map<string, AgentVoiceError>();
  let current: Session | null = null;
  let closed = false;

  function rememberStop(id: string, reason: AgentVoiceError) {
    if (stopped.has(id)) return;
    stopped.set(id, reason);
    if (stopped.size > closedHistorySize) {
      const oldest = stopped.keys().next().value;
      if (oldest !== undefined) stopped.delete(oldest);
    }
  }

  function release(session: Session, reason: AgentVoiceError) {
    if (current !== session) return;
    current = null;
    rememberStop(session.id, reason);
    clearTimeout(session.timer);
    session.controller.abort(reason);
    session.native?.close();
  }

  function renew(session: Session) {
    if (session.timer) {
      session.timer.refresh();
    } else {
      session.timer = setTimeout(() => release(session, sessionClosed()), idleMs);
      session.timer.unref();
    }
  }

  function observe(session: Session, event: NativeCaptionResult) {
    if (current !== session || !session.native || !Number.isSafeInteger(event.endMs) ||
        event.endMs <= session.finalEndMs || (!event.final && event.endMs < session.partialEndMs)) return;
    const text = event.text.trim();
    if (!text) return;
    if (text.length > chatLimits.promptLength) {
      release(session, new AgentVoiceError(413, 'AGENT_VOICE_TEXT_TOO_LONG', '本次识别超出对话字数限制，请重新开启语音并分段说。'));
      return;
    }
    if (!event.final) {
      session.partial = text;
      session.partialEndMs = event.endMs;
      return;
    }
    // A later native utterance can reuse an earlier start timestamp. Its end marks progress.
    session.finalEndMs = event.endMs;
    session.partialEndMs = event.endMs;
    session.partial = null;
    session.finals.push({ sequence: session.nextUtterance++, text });
    if (session.finals.length > utteranceHistorySize) session.finals.shift();
  }

  async function start(id: string): Promise<AgentVoiceState> {
    if (closed || stopped.has(id)) throw sessionClosed();
    if (current) {
      if (current.id !== id) throw new AgentVoiceError(409, 'AGENT_VOICE_BUSY', '另一个窗口正在使用本机语音。');
      return current.opening ?? snapshot(current);
    }
    assertCanStart?.(id);
    const session: Session = {
      id, controller: new AbortController(), native: null, nextFrame: 0, receipts: new Map(), pending: null,
      partial: null, partialEndMs: 0, finals: [], finalEndMs: 0, nextUtterance: 1,
    };
    current = session;
    const { signal } = session.controller;
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return openNative(event => observe(session, event), () => release(session, nativeFailure(!session.native)), signal);
    }).then(native => {
      if (signal.aborted) {
        native.close();
        signal.throwIfAborted();
      }
      return native;
    });
    session.opening = (async () => {
      try {
        const native = await waitFor(work, signal, openTimeoutMs);
        if (signal.aborted) {
          native.close();
          signal.throwIfAborted();
        }
        session.native = native;
        renew(session);
        return snapshot(session);
      } catch {
        if (signal.aborted) throw signal.reason;
        const error = nativeFailure(true);
        release(session, error);
        throw error;
      } finally {
        session.opening = undefined;
      }
    })();
    return session.opening;
  }

  function ready(id: string) {
    const session = current;
    if (!session || session.id !== id || !session.native) throw stopped.get(id) ?? sessionClosed();
    return { session, native: session.native };
  }

  async function write(id: string, sequence: number, pcm: Buffer): Promise<AgentVoiceState> {
    const { session, native } = ready(id);
    if (!Number.isSafeInteger(sequence) || sequence < 0 || !Buffer.isBuffer(pcm) || pcm.length !== agentVoiceLimits.frameBytes) {
      throw new AgentVoiceError(400, 'INVALID_AGENT_VOICE_REQUEST', '语音分段必须是有效的 PCM16 音频。');
    }
    const digest = createHash('sha256').update(pcm).digest('hex');
    const pending = session.pending;
    const received = pending?.sequence === sequence ? pending.digest : session.receipts.get(sequence);
    if (received !== undefined) {
      if (digest !== received) {
        throw new AgentVoiceError(409, 'AGENT_VOICE_FRAME_CONFLICT', '同一语音分段编号的音频已变更。');
      }
      if (pending?.sequence === sequence) await pending.written;
      session.controller.signal.throwIfAborted();
      return snapshot(session);
    }
    if (pending || sequence !== session.nextFrame) {
      throw new AgentVoiceError(409, 'AGENT_VOICE_SEQUENCE', '语音分段顺序不符，请重试原分段。');
    }

    renew(session);
    const { signal } = session.controller;
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return native.write(pcm);
    });
    const written = waitFor(work, signal, frameTimeoutMs).then(() => {
      signal.throwIfAborted();
      session.nextFrame++;
      session.receipts.set(sequence, digest);
      if (session.receipts.size > frameHistorySize) session.receipts.delete(sequence - frameHistorySize);
    }).catch(() => {
      if (signal.aborted) throw signal.reason;
      const error = nativeFailure(false);
      release(session, error);
      throw error;
    }).finally(() => { session.pending = null; });
    session.pending = { sequence, digest, written };
    await written;
    signal.throwIfAborted();
    return snapshot(session);
  }

  return {
    start,
    write,
    stop(id: string) {
      if (current?.id === id) release(current, sessionClosed());
      else rememberStop(id, sessionClosed());
    },
    active: () => current !== null,
    signal: (id: string) => ready(id).session.controller.signal,
    shutdown() {
      closed = true;
      if (current) release(current, sessionClosed());
    },
  };
}
