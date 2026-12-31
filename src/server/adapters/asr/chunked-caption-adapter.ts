import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { captionLimits } from '../../../contracts/captions.ts';
import { recordingLimits } from '../../../contracts/recording.ts';
import type { NativeCaptionResult, NativeCaptionSession } from './native-caption-adapter.ts';

const { endpoint, model, chunkMs } = aiCapabilities.asr;
const bytesPerSample = recordingLimits.bytesPerSample;
// 注意不能用 Math.floor(chunkMs / 1_000)：2.5s 会被截成 2s。
const chunkBytes = Math.round(chunkMs * captionLimits.sampleRate / 1_000) * bytesPerSample;
const requestTimeoutMs = 20_000;
/** 过短的尾块识别质量差且易出幻听，低于此值直接丢弃。 */
const minTailMs = 1_000;
/** 最多同时在途的分块识别请求数：流水线覆盖网络往返，结果仍按块顺序提交。 */
const maxInFlightChunks = 2;
/** 待发送队列上限（块数）：长时间卡顿时丢最旧块保住新鲜音频，不无限堆积内存。 */
const maxQueuedChunks = 12;

export class ChunkedCaptionError extends Error {
  constructor(message: string) { super(message); }
}

type RecognizedSentence = { begin_time?: number; end_time?: number; text?: string };

type ChunkTask = { seq: number; startMs: number; chunk: Buffer };

type ChunkSentence = { text: string; startMs: number; endMs: number };

function readSentences(payload: unknown): RecognizedSentence[] {
  if (!payload || typeof payload !== 'object') return [];
  const value = payload as { output?: { sentence?: RecognizedSentence; sentences?: RecognizedSentence[]; text?: string } };
  const output = value.output;
  if (!output) return [];
  if (Array.isArray(output.sentences)) return output.sentences;
  if (output.sentence) return [output.sentence];
  if (typeof output.text === 'string' && output.text.trim()) return [{ text: output.text }];
  return [];
}

/**
 * Token Plan 非实时 ASR 的分块适配：把逐帧 PCM 累积成分块，调用 multimodal-generation/generation，
 * 把结果映射成与流式识别一致的 NativeCaptionResult。
 *
 * 低延迟要点：
 * - `write()` 只负责切块入队，**不等待** HTTP 往返，因此不会阻塞字幕服务的音频追加路径
 *   （旧实现 `await enqueue(...)`，每次块边界都会把写帧卡住整个识别往返，连带触发写超时误重建）；
 * - 最多 2 块在途并行，结果按块顺序提交（`ready` 缓冲），避免「一块等一块」的串行积压；
 * - 失败语义保持原样：只上报一次错误、不伪造字幕。
 */
export function createChunkedCaptionOpener(fetcher: typeof fetch = fetch) {
  return async function openChunkedCaption(
    { apiKey }: { apiKey: string },
    onResult: (event: NativeCaptionResult) => void,
    onError: (error: Error) => void,
    signal: AbortSignal,
  ): Promise<NativeCaptionSession> {
    if (!apiKey) throw new ChunkedCaptionError('缺少千问 API Key。');
    let buffer = Buffer.alloc(0);
    let samplesWritten = 0;
    /** 当前缓冲第一帧的采样序号，决定该块结果在整场字幕中的时间偏移。 */
    let chunkStartSample = 0;
    let closed = false;
    let failing: Error | undefined;
    const abort = new AbortController();
    const pending: ChunkTask[] = [];
    const completed = new Map<number, ChunkSentence[]>();
    let nextSeq = 0;
    let nextCommit = 0;
    let inFlight = 0;
    let finished = false;
    let settleFinish: (() => void) | undefined;
    const finishedPromise = new Promise<void>(resolve => { settleFinish = resolve; });

    function fail(error: Error) {
      if (failing || closed) return;
      failing = error;
      pending.length = 0;
      completed.clear();
      onError(error);
      checkFinished();
    }

    function checkFinished() {
      if (!finished) return;
      if (inFlight > 0 || pending.length > 0 || completed.size > 0) return;
      settleFinish?.();
    }

    /** 按块顺序提交已完成结果：先完成的块要等前面的块提交完才上屏。 */
    function commitCompleted() {
      while (completed.has(nextCommit)) {
        const sentences = completed.get(nextCommit)!;
        completed.delete(nextCommit);
        nextCommit += 1;
        if (closed || failing) continue;
        for (const sentence of sentences) {
          try {
            onResult({ text: sentence.text, startMs: Math.round(sentence.startMs), endMs: Math.round(sentence.endMs), final: true });
          } catch { /* 字幕服务已关闭该会话。 */ }
        }
      }
    }

    async function recognize(task: ChunkTask): Promise<void> {
      try {
        if (closed || failing) return;
        const wav = encodeWav(task.chunk);
        const dataUri = `data:audio/wav;base64,${wav.toString('base64')}`;
        const requestSignal = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(requestTimeoutMs)]);
        const response = await fetcher(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }] },
            parameters: { format: 'wav', sample_rate: captionLimits.sampleRate, language_hints: ['zh'] },
          }),
          signal: requestSignal,
        });
        if (!response.ok) throw new ChunkedCaptionError(`语音识别服务返回 ${response.status}。`);
        const payload: unknown = await response.json();
        if (closed || failing) return;
        const durationMs = task.chunk.length / bytesPerSample * 1_000 / captionLimits.sampleRate;
        const sentences: ChunkSentence[] = [];
        for (const sentence of readSentences(payload)) {
          const text = typeof sentence.text === 'string' ? sentence.text.trim() : '';
          if (!text) continue;
          const relativeStart = typeof sentence.begin_time === 'number' ? sentence.begin_time : 0;
          const relativeEnd = typeof sentence.end_time === 'number' ? sentence.end_time : durationMs;
          const start = task.startMs + Math.max(0, relativeStart);
          const end = task.startMs + Math.min(durationMs, Math.max(relativeStart + 1, relativeEnd));
          if (end <= start) continue;
          sentences.push({ text, startMs: start, endMs: end });
        }
        completed.set(task.seq, sentences);
        commitCompleted();
      } catch (error) {
        if (closed || signal.aborted) return;
        fail(error instanceof Error ? error : new ChunkedCaptionError('语音识别请求失败。'));
      } finally {
        inFlight -= 1;
        if (!closed && !failing) { pump(); checkFinished(); }
        else checkFinished();
      }
    }

    function pump() {
      while (!closed && !failing && inFlight < maxInFlightChunks && pending.length > 0) {
        const task = pending.shift()!;
        inFlight += 1;
        void recognize(task);
      }
    }

    function enqueue(startMs: number, chunk: Buffer) {
      if (closed || failing) return;
      if (pending.length >= maxQueuedChunks) {
        // 队列过载：丢最旧一块（记为空结果）保住更新鲜的音频，同时不让提交顺序卡死。
        const dropped = pending.shift()!;
        completed.set(dropped.seq, []);
      }
      const task: ChunkTask = { seq: nextSeq, startMs, chunk };
      nextSeq += 1;
      pending.push(task);
      pump();
      commitCompleted();
    }

    const session: NativeCaptionSession = {
      async write(pcm) {
        if (closed || failing) throw failing ?? new ChunkedCaptionError('字幕会话已关闭。');
        if (pcm.byteLength % bytesPerSample !== 0 || pcm.byteLength > recordingLimits.maxChunkBytes) {
          throw new ChunkedCaptionError('字幕音频数据格式无效。');
        }
        if (!pcm.byteLength) return;
        if (buffer.length === 0) chunkStartSample = samplesWritten;
        buffer = Buffer.concat([buffer, Buffer.from(pcm)]);
        samplesWritten += pcm.byteLength / bytesPerSample;
        while (buffer.length >= chunkBytes) {
          const chunk = Buffer.from(buffer.subarray(0, chunkBytes));
          buffer = buffer.subarray(chunkBytes);
          const startMs = chunkStartSample * 1_000 / captionLimits.sampleRate;
          chunkStartSample = samplesWritten - buffer.length / bytesPerSample;
          enqueue(startMs, chunk);
        }
      },
      async finish() {
        if (closed || failing) throw failing ?? new ChunkedCaptionError('字幕会话已关闭。');
        const tailMs = buffer.length / bytesPerSample * 1_000 / captionLimits.sampleRate;
        if (tailMs >= minTailMs) {
          const tail = Buffer.from(buffer);
          const tailStartMs = (samplesWritten - tail.length / bytesPerSample) * 1_000 / captionLimits.sampleRate;
          buffer = Buffer.alloc(0);
          enqueue(tailStartMs, tail);
        }
        finished = true;
        checkFinished();
        await finishedPromise;
        if (failing) throw failing;
      },
      close() {
        closed = true;
        pending.length = 0;
        completed.clear();
        abort.abort();
        checkFinished();
      },
      pending() {
        return inFlight > 0 || pending.length > 0;
      },
    };
    return session;
  };
}

/** 把 PCM16 单声道数据封装成最小 WAV 头。 */
function encodeWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(captionLimits.sampleRate, 24);
  header.writeUInt32LE(captionLimits.sampleRate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export const openChunkedCaption = createChunkedCaptionOpener();
