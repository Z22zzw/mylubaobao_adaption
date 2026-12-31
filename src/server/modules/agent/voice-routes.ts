import type { FastifyInstance, FastifyReply } from 'fastify';
import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';
import { isChatId } from './chat-input.ts';
import { AgentVoiceError, type createAgentVoiceSession } from './voice-session.ts';

type Params = { Params: { id: string } };
type FrameParams = { Params: { id: string; sequence: string } };
const path = '/api/agent/voice/sessions';

function invalid() {
  return new AgentVoiceError(400, 'INVALID_AGENT_VOICE_REQUEST', '语音会话编号或音频分段无效。');
}

function id(value: unknown) {
  if (!isChatId(value)) throw invalid();
  return value;
}

function sequence(value: string) {
  const parsed = Number(value);
  if (!/^(?:0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(parsed)) throw invalid();
  return parsed;
}

function requestId(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, 'id')) throw invalid();
  return id((body as { id: unknown }).id);
}

async function respond(reply: FastifyReply, work: () => unknown) {
  try {
    return reply.send(await work());
  } catch (error) {
    if (!(error instanceof AgentVoiceError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
    });
  }
}

export function registerAgentVoiceRoutes(app: FastifyInstance, voice: ReturnType<typeof createAgentVoiceSession>) {
  app.register(async scope => {
    if (!scope.hasContentTypeParser('application/octet-stream')) {
      scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    }
    scope.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });
    scope.post(path, (request, reply) => respond(reply, () => voice.start(requestId(request.body))));
    scope.put<FrameParams>(path + '/:id/frames/:sequence', { bodyLimit: agentVoiceLimits.frameBytes }, (request, reply) =>
      respond(reply, () => {
        if (!Buffer.isBuffer(request.body)) throw invalid();
        return voice.write(id(request.params.id), sequence(request.params.sequence), request.body);
      }));
    scope.delete<Params>(path + '/:id', (request, reply) => respond(reply, () => {
      voice.stop(id(request.params.id));
      reply.code(204);
    }));
  });
}
