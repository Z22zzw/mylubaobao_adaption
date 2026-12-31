import { captionLimits } from '../../../contracts/captions.ts';
import { recordingLimits } from '../../../contracts/recording.ts';
import type { NativeCaptionResult, NativeCaptionSession } from './native-caption-adapter.ts';

const endpoint = 'wss://token-plan.maas.qianwenaiapi.com/api-ws/v1/realtime?model=qwen-audio-3.0-realtime-plus';
const transcriptionModel = 'fun-asr';
/** 会话上下文官方上限约 300 秒；提前滚动重连，避免长课中途被服务端截断。 */
const rolloverMs = 240_000;
const startupTimeoutMs = 15_000;
const finishTimeoutMs = 4_000;
/** 连续静音超过该值视为一句说完，主动 commit 得到定稿。 */
const silenceCommitMs = 450;
/** 连续讲话一直不断句时，最长每 12 秒强制提交一次，避免字幕只出不定稿。 */
const maxSegmentMs = 12_000;
/** 能量 VAD 判定阈值（16-bit PCM RMS）：教室底噪通常低于 250，正常讲话高于 800。 */
const voiceRmsThreshold = 420;
const maxAppendBytes = 24 * 1024;

export class RealtimeCaptionError extends Error {
  constructor(message: string) { super(message); }
}

type Socket = EventTarget & Pick<WebSocket, 'send' | 'close'> & { readyState: number };
type ConnectOptions = { headers: { Authorization: string } };
type Connect = (url: string, options: ConnectOptions) => Socket;
// Node 24 accepts handshake headers; the project's DOM constructor type omits them.
const NodeWebSocket = WebSocket as typeof WebSocket & { new (url: string, options: ConnectOptions): Socket };

type Segment = { startMs: number; endMs: number };

function frameRms(pcm: Uint8Array): number {
  const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = Math.floor(pcm.byteLength / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = buffer.readInt16LE(i * 2);
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Token Plan `qwen-audio-3.0-realtime-plus` 实时语音模型的流式转写适配器。
 *
 * 协议要点（2026-12-28 实测）：
 * - 必须显式 `input_audio_transcription: { model: 'fun-asr' }`，否则收不到转写事件；
 * - `turn_detection: null` 为手动模式，只转写、不触发模型回复，不产生对话 token；
 * - `…transcription.delta` 的 `text` 是已确认增量、`stash` 是当前未定稿全文，
 *   实时字幕展示「已累积 text + stash」即可随说随出；
 * - `…transcription.completed` 给出整句定稿；同一连接可多次 commit 连续分段。
 *
 * 本地补上协议没有的能力：能量 VAD 判断停顿自动提交、12 秒强制提交、
 * 用已发送 PCM 的字节时钟换算每段起止时间、每 4 分钟滚动重连规避 300 秒会话上限。
 */
export function createRealtimeCaptionOpener(connect: Connect = (url, options) => new NodeWebSocket(url, options)) {
  return async function openRealtimeCaption(
    { apiKey, vocabulary }: { apiKey: string; vocabulary?: Record<string, number> },
    onResult: (result: NativeCaptionResult) => void,
    onError: (error: Error) => void,
    signal?: AbortSignal,
  ): Promise<NativeCaptionSession> {
    if (signal?.aborted) throw new RealtimeCaptionError('实时语音转写已关闭。');
    if (!apiKey) throw new RealtimeCaptionError('缺少千问 API Key。');
    let socket: Socket | null = null;
    let ready = false;
    let closed = false;
    let finishing = false;
    let failing: Error | undefined;
    let openSettled = false;
    let settleOpen: (() => void) | undefined;
    let rejectOpen: ((error: Error) => void) | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let rolloverTimer: ReturnType<typeof setTimeout> | undefined;
    let finishWait: (() => void) | undefined;

    let totalSamples = 0;
    let segmentHasVoice = false;
    let segmentStartMs: number | null = null;
    let lastVoiceEndMs = 0;
    let silenceMs = 0;
    let awaitingCommit = false;
    const pendingSegments: Segment[] = [];
    let currentItemId = '';
    let itemSeq = 0;
    let confirmedText = '';
    let lastPartial = '';
    let queued: Buffer[] = [];
    let queuedBytes = 0;
    const reconnectBudgetBytes = captionLimits.sampleRate * recordingLimits.bytesPerSample * 2;

    const totalMs = () => totalSamples * 1_000 / captionLimits.sampleRate;
    // 热词只带合法权重（1–5，50 为超级热词），最多 2000 个词；用于纠正「鲁宝宝」等短唤醒词的识别。
    const hotwordEntries = Object.entries(vocabulary ?? {})
      .filter(([word, weight]) => typeof word === 'string' && word.trim().length > 0 && Number.isFinite(weight) && weight > 0)
      .slice(0, 2000);

    function fail(error: Error) {
      if (closed || failing) return;
      failing = error;
      clearTimeout(startupTimer);
      clearTimeout(rolloverTimer);
      onError(error);
      try { socket?.close(); } catch { /* 已关闭 */ }
      rejectOpen?.(error);
      finishWait?.();
    }

    function partial(text: string, startMs: number, endMs: number) {
      if (closed || failing || !text.trim()) return;
      if (text === lastPartial) return;
      lastPartial = text;
      onResult({
        text, startMs: Math.round(startMs), endMs: Math.round(Math.max(startMs + 1, endMs)),
        final: false, sentenceId: itemSeq,
      });
    }

    function flushFinal(transcript: string) {
      const segment = pendingSegments.shift();
      awaitingCommit = false;
      currentItemId = '';
      confirmedText = '';
      lastPartial = '';
      if (!segment) return;
      // 完成事件可能略早/略晚于音频时钟；用一个单调的兜底范围保证时间轴有效。
      const startMs = segment.startMs;
      const endMs = Math.max(startMs + 1, segment.endMs);
      if (transcript.trim()) {
        onResult({ text: transcript.trim(), startMs: Math.round(startMs), endMs: Math.round(endMs), final: true });
      }
      if (finishing && pendingSegments.length === 0) finishWait?.();
    }

    function send(payload: unknown) {
      if (!socket || socket.readyState !== 1) throw new RealtimeCaptionError('实时语音转写连接尚未就绪。');
      socket.send(JSON.stringify(payload));
    }

    function commit() {
      if (!segmentHasVoice || awaitingCommit || closed || failing || !ready) return;
      const startMs = segmentStartMs ?? lastVoiceEndMs;
      pendingSegments.push({ startMs, endMs: Math.max(lastVoiceEndMs, startMs + 1) });
      awaitingCommit = true;
      segmentHasVoice = false;
      segmentStartMs = null;
      silenceMs = 0;
      try {
        send({ type: 'input_audio_buffer.commit' });
      } catch (error) {
        fail(error instanceof Error ? error : new RealtimeCaptionError('实时语音提交失败。'));
      }
      // 提交后紧跟的音频进入下一段；重新计时。
    }

    function analyze(pcm: Buffer) {
      const frameMs = captionLimits.frameMs;
      const stepBytes = Math.round(captionLimits.sampleRate * recordingLimits.bytesPerSample * frameMs / 1_000);
      const bytesPerMs = captionLimits.sampleRate * recordingLimits.bytesPerSample / 1_000;
      const baseMs = totalMs();
      let offset = 0;
      while (offset < pcm.byteLength) {
        const end = Math.min(pcm.byteLength, offset + stepBytes);
        const frame = pcm.subarray(offset, end);
        const frameStartMs = baseMs + offset / bytesPerMs;
        const frameEndMs = baseMs + end / bytesPerMs;
        offset = end;
        const voiced = frameRms(frame) >= voiceRmsThreshold;
        if (voiced) {
          if (!segmentHasVoice) {
            segmentHasVoice = true;
            segmentStartMs = Math.max(0, frameStartMs);
          }
          lastVoiceEndMs = frameEndMs;
          silenceMs = 0;
        } else if (segmentHasVoice) {
          silenceMs += frameMs;
        }
        if (segmentHasVoice && !awaitingCommit) {
          if (silenceMs >= silenceCommitMs || totalMs() - (segmentStartMs ?? totalMs()) >= maxSegmentMs) commit();
        }
      }
    }

    function sendAudio(pcm: Buffer) {
      for (let offset = 0; offset < pcm.byteLength; offset += maxAppendBytes) {
        send({ type: 'input_audio_buffer.append', audio: pcm.subarray(offset, offset + maxAppendBytes).toString('base64') });
      }
    }

    function resetConnectionState() {
      ready = false;
      currentItemId = '';
      confirmedText = '';
      lastPartial = '';
    }

    function rollover() {
      if (closed || failing || finishing) return;
      if (segmentHasVoice || awaitingCommit || pendingSegments.length > 0) {
        rolloverTimer = setTimeout(rollover, 2_000);
        rolloverTimer.unref?.();
        return;
      }
      resetConnectionState();
      const previous = socket;
      socket = null;
      try { previous?.close(); } catch { /* 已关闭 */ }
      openSocket();
    }

    function openSocket() {
      if (closed || failing) return;
      let next: Socket;
      try {
        next = connect(endpoint, { headers: { Authorization: `Bearer ${apiKey}` } });
      } catch {
        fail(new RealtimeCaptionError('实时语音转写连接失败，请检查网络与 API Key。'));
        return;
      }
      socket = next;
      const isCurrent = () => socket === next;
      next.addEventListener('open', () => {
        if (!isCurrent()) return;
        try {
          send({
            type: 'session.update',
            session: {
              modalities: ['text'],
              input_audio_transcription: {
                model: transcriptionModel,
                ...(hotwordEntries.length ? { corpus: { vocabulary: Object.fromEntries(hotwordEntries) } } : {}),
              },
              turn_detection: null,
              instructions: '你只做课堂语音转写，不要回答或闲聊。',
            },
          });
        } catch (error) {
          fail(error instanceof Error ? error : new RealtimeCaptionError('实时语音转写初始化失败。'));
        }
      });
      next.addEventListener('message', (event: Event) => {
        if (!isCurrent() || closed || failing) return;
        let message: { type?: unknown; item_id?: unknown; text?: unknown; stash?: unknown; transcript?: unknown; error?: { message?: unknown } };
        try {
          message = JSON.parse(String((event as MessageEvent).data)) as typeof message;
        } catch {
          return;
        }
        const type = typeof message.type === 'string' ? message.type : '';
        if (type === 'session.updated') {
          ready = true;
          if (!openSettled) {
            openSettled = true;
            clearTimeout(startupTimer);
            settleOpen?.();
          }
          if (queued.length) {
            const buffered = queued;
            queued = [];
            queuedBytes = 0;
            try { for (const chunk of buffered) sendAudio(chunk); }
            catch (error) { fail(error instanceof Error ? error : new RealtimeCaptionError('实时语音发送失败。')); }
          }
          clearTimeout(rolloverTimer);
          rolloverTimer = setTimeout(rollover, rolloverMs);
          rolloverTimer.unref?.();
          return;
        }
        if (type === 'conversation.item.input_audio_transcription.delta') {
          const itemId = typeof message.item_id === 'string' ? message.item_id : '';
          if (itemId !== currentItemId) {
            currentItemId = itemId;
            itemSeq += 1;
            confirmedText = '';
            lastPartial = '';
          }
          const delta = typeof message.text === 'string' ? message.text : '';
          const stash = typeof message.stash === 'string' ? message.stash : '';
          confirmedText += delta;
          const text = confirmedText + stash;
          const startMs = segmentStartMs ?? lastVoiceEndMs;
          partial(text, startMs, Math.max(totalMs(), lastVoiceEndMs));
          return;
        }
        if (type === 'conversation.item.input_audio_transcription.completed') {
          const transcript = typeof message.transcript === 'string' ? message.transcript : '';
          flushFinal(transcript);
          return;
        }
        if (type === 'error') {
          const reason = typeof message.error?.message === 'string' ? message.error.message : '实时语音转写返回错误。';
          fail(new RealtimeCaptionError(reason));
        }
      });
      next.addEventListener('error', () => {
        if (!isCurrent()) return;
        fail(new RealtimeCaptionError(openSettled ? '实时语音转写连接中断。' : '实时语音转写连接失败，请检查网络与 API Key。'));
      });
      next.addEventListener('close', () => {
        if (!isCurrent() || closed || failing || finishing) return;
        fail(new RealtimeCaptionError(openSettled ? '实时语音转写连接已断开。' : '实时语音转写连接失败，请检查网络与 API Key。'));
      });
    }

    openSocket();
    await new Promise<void>((resolve, reject) => {
      if (openSettled) { resolve(); return; }
      if (failing) { reject(failing); return; }
      settleOpen = resolve;
      rejectOpen = reject;
      startupTimer = setTimeout(() => {
        const error = new RealtimeCaptionError('启动实时语音转写超时。');
        fail(error);
        reject(error);
      }, startupTimeoutMs);
      startupTimer.unref?.();
    });
    if (signal) {
      if (signal.aborted) { closed = true; try { (socket as Socket | null)?.close(); } catch { /* ignore */ } throw new RealtimeCaptionError('实时语音转写已关闭。'); }
      signal.addEventListener('abort', () => { closed = true; clearTimeout(rolloverTimer); try { (socket as Socket | null)?.close(); } catch { /* ignore */ } }, { once: true });
    }

    const session: NativeCaptionSession = {
      async write(pcm) {
        if (closed || failing) throw failing ?? new RealtimeCaptionError('实时语音转写已关闭。');
        if (!pcm.byteLength) return;
        if (pcm.byteLength % recordingLimits.bytesPerSample !== 0) throw new RealtimeCaptionError('字幕音频数据格式无效。');
        const copy = Buffer.from(pcm);
        analyze(copy);
        totalSamples += copy.byteLength / recordingLimits.bytesPerSample;
        if (ready && socket && socket.readyState === 1) {
          sendAudio(copy);
        } else {
          queuedBytes += copy.byteLength;
          if (queuedBytes > reconnectBudgetBytes) {
            fail(new RealtimeCaptionError('实时语音转写重连期间音频积压超限。'));
            return;
          }
          queued.push(copy);
        }
      },
      async finish() {
        if (closed) return;
        finishing = true;
        clearTimeout(rolloverTimer);
        if (segmentHasVoice && !awaitingCommit && ready) commit();
        if (pendingSegments.length > 0) {
          await new Promise<void>(resolve => {
            finishWait = resolve;
            const timer = setTimeout(resolve, finishTimeoutMs);
            timer.unref?.();
          });
        }
        closed = true;
        try { (socket as Socket | null)?.close(); } catch { /* ignore */ }
      },
      close() {
        closed = true;
        clearTimeout(rolloverTimer);
        clearTimeout(startupTimer);
        try { (socket as Socket | null)?.close(); } catch { /* ignore */ }
      },
      pending() {
        return segmentHasVoice || awaitingCommit || pendingSegments.length > 0;
      },
    };
    return session;
  };
}
