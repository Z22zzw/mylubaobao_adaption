import type { FastifyInstance } from 'fastify';
import { mergeWaves, splitSpeech } from './minutes-speech.ts';

export class MinutesSpeechError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const speechPath = '/api/minutes/speech';
const bodyLimit = 64 * 1024;
const maxTextLength = 20_000;
// 并发合成上限：each segment 独立进程/临时目录，可并行；限流避免瞬时拉起过多 say/云合成请求。
const maxConcurrentSynthesis = 4;

function readText(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('text' in body) || typeof body.text !== 'string') {
    throw new MinutesSpeechError(400, 'MINUTES_SPEECH_INPUT', '朗读书写内容无效。');
  }
  const text = body.text.trim();
  if (!text || Array.from(text).length > maxTextLength) {
    throw new MinutesSpeechError(400, 'MINUTES_SPEECH_INPUT', '朗读内容为空或过长。');
  }
  return text;
}

/** 带并发上限、按输入顺序返回结果的并行 map。 */
async function mapLimited<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 纪要朗读：把成文总结分段并行合成后合并为一段 WAV 返回；不依赖语音会话。 */
export function registerMinutesSpeechRoutes(
  app: FastifyInstance,
  synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>,
) {
  app.post(speechPath, {
    bodyLimit,
    async onRequest(_request, reply) { reply.header('Cache-Control', 'no-store'); },
  }, async (request, reply) => {
    const connection = new AbortController();
    const abort = () => connection.abort();
    const onClose = () => { if (!reply.raw.writableFinished) abort(); };
    request.raw.once('aborted', abort);
    reply.raw.once('close', onClose);
    try {
      if (connection.signal.aborted || request.raw.aborted || reply.raw.destroyed) return reply;
      const parts = splitSpeech(readText(request.body));
      if (!parts.length) throw new MinutesSpeechError(400, 'MINUTES_SPEECH_INPUT', '朗读内容为空。');
      connection.signal.throwIfAborted();
      // 并行合成显著缩短长总结等待：串行为 N×单段耗时，并发后约为 ceil(N/上限)×单段耗时。
      const waves = await mapLimited(parts, maxConcurrentSynthesis, part => {
        connection.signal.throwIfAborted();
        return synthesize(part, connection.signal);
      });
      if (reply.raw.destroyed) return reply;
      return reply.type('audio/wav').send(mergeWaves(waves));
    } catch (error) {
      if (connection.signal.aborted) return reply;
      if (error instanceof MinutesSpeechError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      const message = error instanceof Error ? error.message : '语音合成失败，请稍后重试。';
      return reply.code(503).send({ code: 'MINUTES_SPEECH_UNAVAILABLE', message, retryable: true });
    } finally {
      request.raw.off('aborted', abort);
      reply.raw.off('close', onClose);
    }
  });
}
