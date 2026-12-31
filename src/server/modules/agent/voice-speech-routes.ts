import type { FastifyInstance } from 'fastify';
import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';
import { synthesizeTingting, TingtingSpeechInputError } from '../../adapters/tts/tingting-tts.ts';
import { TokenPlanSpeechError } from '../../adapters/tts/token-plan-tts.ts';
import { AgentVoiceError } from './voice-session.ts';

const speechPath = '/api/agent/voice/sessions/:id/speech';
const bodyLimit = 4 * 1024;

function invalidText() {
  return new AgentVoiceError(400, 'AGENT_VOICE_SPEECH_INPUT', `请输入 1 至 ${agentVoiceLimits.maxSpeechLength} 字的语音文本。`);
}

function readText(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('text' in body) || typeof body.text !== 'string') throw invalidText();
  const text = body.text.trim();
  if (!text || Array.from(text).length > agentVoiceLimits.maxSpeechLength) throw invalidText();
  return text;
}

function failureFor(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) {
    if (signal.reason instanceof AgentVoiceError) return signal.reason;
    return new AgentVoiceError(409, 'AGENT_VOICE_SESSION', '语音会话已结束，请重新开启语音。');
  }
  if (error instanceof AgentVoiceError) return error;
  if (error instanceof TingtingSpeechInputError || error instanceof TokenPlanSpeechError && error.statusCode === 400) return invalidText();
  if (error instanceof TokenPlanSpeechError) {
    return new AgentVoiceError(error.statusCode, 'AGENT_VOICE_SPEECH_UNAVAILABLE', error.message);
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return new AgentVoiceError(503, 'AGENT_VOICE_SPEECH_TIMEOUT', '语音合成超时，请重试。');
  }
  return new AgentVoiceError(503, 'AGENT_VOICE_SPEECH_UNAVAILABLE', '无法合成本机语音，请检查 macOS 的婷婷语音是否已安装。');
}

export function registerAgentVoiceSpeechRoutes(
  app: FastifyInstance,
  signalForSession: (id: string) => AbortSignal,
  synthesize: (text: string, signal: AbortSignal) => Promise<Buffer> = synthesizeTingting,
) {
  let active: AbortSignal | undefined;
  app.post<{ Params: { id: string } }>(speechPath, {
    bodyLimit,
    async onRequest(_request, reply) { reply.header('Cache-Control', 'no-store'); },
  }, async (request, reply) => {
    const connection = new AbortController();
    const abort = () => connection.abort();
    const close = () => { if (!reply.raw.writableFinished) abort(); };
    const disconnected = () => connection.signal.aborted || request.raw.aborted || reply.raw.destroyed;
    request.raw.once('aborted', abort);
    reply.raw.once('close', close);
    let signal: AbortSignal | undefined;
    try {
      if (disconnected()) return reply;
      const text = readText(request.body);
      signal = AbortSignal.any([signalForSession(request.params.id), connection.signal]);
      signal.throwIfAborted();
      if (active && !active.aborted) {
        throw new AgentVoiceError(409, 'AGENT_VOICE_SPEECH_BUSY', '上一段语音正在合成，请稍后重试。');
      }
      active = signal;
      const wav = await synthesize(text, signal);
      if (disconnected()) return reply;
      signal.throwIfAborted();
      return reply.type('audio/wav').send(wav);
    } catch (error) {
      if (disconnected()) return reply;
      const failure = failureFor(error, signal);
      return reply.code(failure.statusCode).send({
        code: failure.code, message: failure.message, retryable: failure.statusCode >= 500, requestId: request.id,
      });
    } finally {
      if (active === signal) active = undefined;
      request.raw.off('aborted', abort);
      reply.raw.off('close', close);
    }
  });
}
