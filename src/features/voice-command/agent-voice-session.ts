import { agentVoiceLimits, type AgentVoiceState } from '../../contracts/agent-voice.ts';
import { chatLimits } from '../../contracts/chat.ts';
import { createAgentSpeechSegments } from './agent-voice-segments.ts';

export type SubmitVoice = (text: string, signal: AbortSignal, onDelta: (text: string) => void) => Promise<boolean>;
export type AgentVoiceMode = { kind: 'reply'; submit: SubmitVoice } |
  { kind: 'command'; onFinal: (text: string) => void; commandLabel?: string };
export type AgentVoiceView = {
  state: 'idle' | 'starting' | 'listening' | 'generating' | 'speaking';
  partial: string | null;
  error: string | null;
  canStopReply: boolean;
};
export const idleVoice: AgentVoiceView = { state: 'idle', partial: null, error: null, canStopReply: false };

type Capture = { context: AudioContext; close: (flush: false) => Promise<void> };
export type AgentVoiceServices = {
  capture: (signal: AbortSignal, onFrame: (bytes: ArrayBuffer) => void, onInterrupted: (reason: 'device' | 'processor') => void) => Promise<Capture>;
  open: (id: string, signal: AbortSignal) => Promise<AgentVoiceState>;
  append: (id: string, sequence: number, bytes: ArrayBuffer, signal: AbortSignal) => Promise<AgentVoiceState>;
  remove: (id: string) => Promise<void>;
  speech: (id: string, text: string, signal: AbortSignal) => Promise<ArrayBuffer>;
  // 云端沙箱无本机 TTS，用浏览器原生语音朗读。抛出 UnsupportedBrowserSpeech 时回退到 speech。
  speak?: (text: string, signal: AbortSignal) => Promise<void>;
};

type Reply = {
  controller: AbortController;
  segments: ReturnType<typeof createAgentSpeechSegments>;
  queued: string[];
  sources: Set<AudioBufferSourceNode>;
  nextStart: number;
  submitting: boolean;
  synthesizing: boolean;
  speechFailed: boolean;
};
type Command = {
  label?: string;
  listenTimer?: ReturnType<typeof setTimeout>;
  settleTimer?: ReturnType<typeof setTimeout>;
  windowElapsed: boolean;
};
type Session = {
  id: string;
  controller: AbortController;
  capture: Capture | null;
  openingRequested: boolean;
  ready: boolean;
  frames: ArrayBuffer[];
  uploading: boolean;
  nextFrame: number;
  lastFinal: number;
  pendingUtterances: string[];
  partial: string | null;
  reply: Reply | null;
  command: Command | null;
  closeTask: Promise<void> | null;
  error: string | null;
};

const maxBufferedFrames = 20;
const maxQueuedSpeech = 24;
const maxAudioSources = 2;
const commandSettleMs = 600;
const commandListenMs = 11_000;

function stopAudio(reply: Reply) {
  reply.queued.length = 0;
  for (const source of reply.sources) {
    source.onended = null;
    source.stop();
    source.disconnect();
  }
  reply.sources.clear();
}

function message(error: unknown, fallback: string) {
  return error instanceof Error && error.name === 'Error' && error.message ? error.message : fallback;
}

export class AgentVoiceSession {
  private readonly services: AgentVoiceServices;
  private readonly notify: (view: AgentVoiceView) => void;
  private mode: AgentVoiceMode;
  private session: Session | null = null;
  private submitting = false;
  private view = idleVoice;

  constructor(services: AgentVoiceServices, mode: AgentVoiceMode, notify: (view: AgentVoiceView) => void) {
    this.services = services;
    this.mode = mode;
    this.notify = notify;
  }

  setMode(mode: AgentVoiceMode) { this.mode = mode; }

  private current(session: Session) {
    return this.session === session && !session.controller.signal.aborted;
  }

  private currentReply(session: Session, reply: Reply) {
    return this.current(session) && session.reply === reply && !reply.controller.signal.aborted;
  }

  private show(view: AgentVoiceView) {
    const previous = this.view;
    this.view = view;
    if (view.state !== previous.state || view.partial !== previous.partial ||
        view.error !== previous.error || view.canStopReply !== previous.canStopReply) this.notify(view);
  }

  private publish() {
    const session = this.session;
    if (!session) return;
    const reply = session.reply;
    const canStopReply = !!reply && !reply.controller.signal.aborted;
    const state = !session.ready ? 'starting' : !canStopReply ? 'listening' : reply.sources.size ? 'speaking' : 'generating';
    this.show({ state, partial: session.partial, error: session.error, canStopReply });
  }

  start() {
    if (this.session) return;
    const session: Session = {
      id: crypto.randomUUID(), controller: new AbortController(), capture: null, openingRequested: false, ready: false,
      frames: [], uploading: false, nextFrame: 0, lastFinal: -1, pendingUtterances: [], partial: null, reply: null, error: null,
      command: this.mode.kind === 'command' ? { label: this.mode.commandLabel, windowElapsed: false } : null, closeTask: null,
    };
    this.session = session;
    this.publish();
    void this.open(session);
  }

  close(notify = true) {
    if (this.session) this.release(this.session);
    // Scope cleanup may already have reset the internal view while the component still shows the old scope.
    this.view = idleVoice;
    if (notify) this.notify(idleVoice);
  }

  stopReply() {
    const session = this.session;
    if (session?.reply) this.cancelReply(session, session.reply);
  }

  private release(session: Session) {
    this.session = null;
    void this.closeResources(session).catch(() => {});
  }

  private closeResources(session: Session) {
    if (session.closeTask) return session.closeTask;
    clearTimeout(session.command?.listenTimer);
    clearTimeout(session.command?.settleTimer);
    session.controller.abort();
    if (session.reply) {
      session.reply.controller.abort();
      stopAudio(session.reply);
    }
    session.frames.length = 0;
    session.pendingUtterances.length = 0;
    session.closeTask = Promise.all([
      session.capture?.close(false),
      session.openingRequested ? this.services.remove(session.id) : undefined,
    ]).then(() => {});
    return session.closeTask;
  }

  private fail(session: Session, error: string) {
    if (!this.current(session)) return;
    this.release(session);
    this.show({ ...idleVoice, error });
  }

  private async open(session: Session) {
    try {
      const capture = await this.services.capture(session.controller.signal, bytes => this.enqueue(session, bytes), reason => {
        this.fail(session, reason === 'device' ? '麦克风已中断，请重新开启语音。' : '音频处理已中断，请重新开启语音。');
      });
      if (!this.current(session)) {
        void capture.close(false).catch(() => {});
        return;
      }
      session.capture = capture;
      session.openingRequested = true;
      const initial = await this.services.open(session.id, session.controller.signal);
      if (!this.current(session)) return;
      session.ready = true;
      if (session.command) {
        const label = session.command.label ?? '会议指令';
        session.command.listenTimer = setTimeout(() => {
          this.fail(session, `没有收到完整的${label}，请重新开启语音并说出一项操作。`);
        }, commandListenMs);
      }
      this.accept(session, initial);
    } catch (error) {
      this.fail(session, message(error, '无法开启本机语音，请检查麦克风和识别服务。'));
    }
  }

  private enqueue(session: Session, bytes: ArrayBuffer) {
    if (!this.current(session) || !session.ready) return;
    if (bytes.byteLength !== agentVoiceLimits.frameBytes || session.frames.length >= maxBufferedFrames) {
      this.fail(session, '语音采样或上传中断，请重新开启语音。');
      return;
    }
    session.frames.push(bytes);
    if (!session.uploading) void this.upload(session);
  }

  private async upload(session: Session) {
    session.uploading = true;
    try {
      while (this.current(session) && session.frames.length) {
        const next = await this.services.append(session.id, session.nextFrame, session.frames[0], session.controller.signal);
        if (!this.current(session)) return;
        session.frames.shift();
        session.nextFrame += 1;
        this.accept(session, next);
      }
    } catch (error) {
      this.fail(session, message(error, '语音连接已中断，请重新开启语音。'));
    } finally {
      session.uploading = false;
    }
  }

  private accept(session: Session, snapshot: AgentVoiceState) {
    if (snapshot.sessionId !== session.id || (snapshot.partial !== null && typeof snapshot.partial !== 'string') ||
        !Array.isArray(snapshot.finals) || snapshot.finals.some(item => !item || !Number.isSafeInteger(item.sequence) ||
          item.sequence < 0 || typeof item.text !== 'string')) throw new Error('语音识别回执无效，请重新开启语音。');
    const previous = session.partial;
    session.partial = snapshot.partial?.trim() ? snapshot.partial : null;
    let newFinal = false;
    for (const { sequence, text } of snapshot.finals) {
      if (sequence <= session.lastFinal) continue;
      session.lastFinal = sequence;
      if (text.trim()) {
        newFinal = true;
        session.pendingUtterances.push(text);
      }
    }
    if (session.pendingUtterances.join('\n').length > chatLimits.promptLength) {
      this.fail(session, '待发送的语音内容过长，请重新开启语音后分段说。');
      return;
    }
    if (session.command) {
      this.acceptCommand(session, session.command, newFinal);
      this.publish();
      return;
    }
    if (session.reply && (newFinal || (session.partial && previous !== session.partial))) this.cancelReply(session, session.reply);
    this.pump();
    this.publish();
  }

  private acceptCommand(session: Session, command: Command, newFinal: boolean) {
    if (newFinal && command.settleTimer === undefined) {
      command.settleTimer = setTimeout(() => {
        command.windowElapsed = true;
        void this.finishCommand(session, command);
      }, commandSettleMs);
    }
    if (command.windowElapsed) void this.finishCommand(session, command);
  }

  private async finishCommand(session: Session, command: Command) {
    if (!this.current(session) || session.frames.length || session.partial || !session.pendingUtterances.length) return;
    const text = session.pendingUtterances.join('；');
    try {
      await this.closeResources(session);
    } catch {
      if (this.session === session) {
        this.session = null;
        this.show({ ...idleVoice, error: '无法确认语音会话已关闭，请重试。' });
      }
      return;
    }
    if (this.session !== session) return;
    this.session = null;
    this.show(idleVoice);
    try {
      if (this.mode.kind === 'command') this.mode.onFinal(text);
    } catch {
      this.show({ ...idleVoice, error: `无法处理${command.label ?? '会议语音指令'}，请重试。` });
    }
  }

  private cancelReply(session: Session, reply: Reply) {
    if (reply.controller.signal.aborted) return;
    reply.controller.abort();
    stopAudio(reply);
    this.settleReply(session, reply);
    this.publish();
  }

  private pump() {
    const session = this.session;
    if (this.mode.kind !== 'reply' || !session?.ready || session.command || this.submitting ||
        session.reply || session.partial || !session.pendingUtterances.length) return;
    const reply: Reply = {
      controller: new AbortController(), segments: createAgentSpeechSegments(), queued: [], sources: new Set(), nextStart: 0,
      submitting: true, synthesizing: false, speechFailed: false,
    };
    const text = session.pendingUtterances.join('\n');
    session.pendingUtterances.length = 0;
    session.error = null;
    session.reply = reply;
    this.submitting = true;
    this.publish();
    void this.runReply(session, reply, text, this.mode.submit);
  }

  private async runReply(session: Session, reply: Reply, text: string, submit: SubmitVoice) {
    try {
      const complete = await submit(text, reply.controller.signal, delta => {
        if (reply.submitting && !reply.speechFailed && this.currentReply(session, reply)) {
          this.queueSpeech(session, reply, reply.segments.push(delta));
        }
      });
      if (!this.currentReply(session, reply)) return;
      if (complete) this.queueSpeech(session, reply, reply.segments.finish());
      else this.failReply(session, reply);
    } catch {
      if (this.currentReply(session, reply)) this.failReply(session, reply);
    } finally {
      reply.submitting = false;
      this.submitting = false;
      this.settleReply(session, reply);
      this.pump();
      this.publish();
    }
  }

  private failReply(session: Session, reply: Reply) {
    session.error = '语音回复未完成，已停止播报。';
    this.cancelReply(session, reply);
  }

  private settleReply(session: Session, reply: Reply) {
    if (!this.current(session) || session.reply !== reply || reply.submitting) return;
    if (!reply.controller.signal.aborted && (reply.synthesizing || reply.queued.length || reply.sources.size)) return;
    session.reply = null;
    this.pump();
  }

  private queueSpeech(session: Session, reply: Reply, segments: string[]) {
    if (reply.speechFailed) return;
    for (const segment of segments) {
      const text = segment.trim();
      if (Array.from(text).length > agentVoiceLimits.maxSpeechLength || reply.queued.length >= maxQueuedSpeech) {
        this.failSpeech(session, reply, '语音回复超过播报长度，文字回复仍可查看。');
        return;
      }
      if (text) reply.queued.push(text);
    }
    if (!reply.synthesizing && reply.queued.length) void this.playSpeech(session, reply);
  }

  private failSpeech(session: Session, reply: Reply, error: string) {
    reply.speechFailed = true;
    stopAudio(reply);
    session.error = error;
    this.publish();
  }

  private browserSpeechUnsupported = false;

  private get browserSpeak() {
    return !this.browserSpeechUnsupported ? this.services.speak : undefined;
  }

  private async playBrowserSpeech(session: Session, reply: Reply) {
    if (reply.synthesizing || reply.speechFailed || !this.currentReply(session, reply)) return;
    reply.synthesizing = true;
    const speak = this.browserSpeak!;
    let text = '';
    try {
      while (this.currentReply(session, reply) && !reply.speechFailed && reply.queued.length) {
        text = reply.queued.shift()!;
        await speak(text, reply.controller.signal);
      }
    } catch (error) {
      if (!this.currentReply(session, reply)) return;
      if (error instanceof Error && error.name === 'UnsupportedBrowserSpeech') {
        // 云端浏览器语音不可用：本次改走后端 wav 链路，把已取出的文本放回队列。
        reply.queued.unshift(text);
        this.browserSpeechUnsupported = true;
        reply.synthesizing = false;
        void this.playSpeech(session, reply);
        return;
      }
      this.failSpeech(session, reply, message(error, '无法播报语音，文字回复仍可查看。'));
    } finally {
      reply.synthesizing = false;
      this.settleReply(session, reply);
      this.publish();
    }
  }

  private async playSpeech(session: Session, reply: Reply) {
    if (this.browserSpeak) { await this.playBrowserSpeech(session, reply); return; }
    const context = session.capture?.context;
    if (!context || reply.synthesizing || reply.speechFailed || reply.sources.size >= maxAudioSources || !this.currentReply(session, reply)) return;
    reply.synthesizing = true;
    try {
      while (this.currentReply(session, reply) && !reply.speechFailed && reply.queued.length && reply.sources.size < maxAudioSources) {
        const text = reply.queued.shift()!;
        const bytes = await this.services.speech(session.id, text, reply.controller.signal);
        if (!this.currentReply(session, reply) || reply.speechFailed) return;
        const buffer = await context.decodeAudioData(bytes);
        if (!this.currentReply(session, reply) || reply.speechFailed) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = () => {
          source.disconnect();
          reply.sources.delete(source);
          if (!this.currentReply(session, reply)) return;
          if (reply.queued.length) void this.playSpeech(session, reply);
          this.settleReply(session, reply);
          this.publish();
        };
        const start = Math.max(context.currentTime, reply.nextStart);
        source.start(start);
        reply.nextStart = start + buffer.duration;
        reply.sources.add(source);
        this.publish();
      }
    } catch (error) {
      if (this.currentReply(session, reply)) this.failSpeech(session, reply, message(error, '无法播报本机语音，文字回复仍可查看。'));
    } finally {
      reply.synthesizing = false;
      this.settleReply(session, reply);
      this.publish();
    }
  }
}
