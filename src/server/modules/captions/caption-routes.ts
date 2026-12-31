import type { FastifyInstance, FastifyReply } from 'fastify';
import { captionLimits } from '../../../contracts/captions.ts';
import { MeetingStoreError } from '../meetings/meeting-service.ts';
import { CaptionError, type createCaptionService } from './caption-service.ts';

type IdParams = { Params: { id: string } };
type FrameParams = { Params: { id: string; sequence: string } };
const prefix = '/api/meetings/:id/captions';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function invalid() {
  return new CaptionError(400, 'INVALID_CAPTION_REQUEST', '字幕请求的编号、时点或分段无效。');
}

function id(value: unknown) {
  if (typeof value !== 'string' || !uuid.test(value)) throw invalid();
  return value;
}

function number(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) throw invalid();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw invalid();
  return parsed;
}

function fields(body: unknown, required: string[], optional: string[] = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !required.every(key => Object.hasOwn(body, key)) ||
      !Object.keys(body).every(key => required.includes(key) || optional.includes(key))) throw invalid();
  return body as Record<string, unknown>;
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (!(error instanceof CaptionError || error instanceof MeetingStoreError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
    });
  }
}

export function registerCaptionRoutes(app: FastifyInstance, captions: ReturnType<typeof createCaptionService>) {
  if (!app.hasContentTypeParser('application/octet-stream')) {
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  }

  app.get<IdParams>(prefix, (request, reply) => respond(reply, () => {
    const owner = request.headers['x-caption-owner'];
    return captions.status(id(request.params.id), owner === undefined ? undefined : id(owner));
  }));
  app.post<IdParams>(prefix + '/start', (request, reply) => respond(reply, () => {
    const { ownerId } = fields(request.body, ['ownerId']);
    return captions.start(id(request.params.id), id(ownerId));
  }));
  // 另一个窗口卡住时收回字幕控制权；旧会话按中断收尾，调用方随后自行 start。
  app.post<IdParams>(prefix + '/takeover', (request, reply) => respond(reply, () => {
    const body = request.body as { ownerId?: unknown } | null;
    const owner = typeof body?.ownerId === 'string' ? id(body.ownerId) : '';
    return captions.takeover(id(request.params.id), owner);
  }));
  app.post<IdParams>(prefix + '/stop', (request, reply) => respond(reply, () => {
    const { ownerId, sessionId, interrupted } = fields(request.body, ['ownerId', 'sessionId'], ['interrupted']);
    if (interrupted !== undefined && typeof interrupted !== 'boolean') throw invalid();
    return captions.stop(id(request.params.id), id(ownerId), id(sessionId), interrupted);
  }));
  app.put<FrameParams>(prefix + '/frames/:sequence', { bodyLimit: captionLimits.maxUploadFrameBytes }, (request, reply) =>
    respond(reply, () => {
      if (!Buffer.isBuffer(request.body)) throw invalid();
      const discontinuity = request.headers['x-caption-discontinuity'];
      if (discontinuity !== undefined && discontinuity !== '1') throw invalid();
      return captions.append(id(request.params.id), id(request.headers['x-caption-owner']),
        id(request.headers['x-caption-session']), number(request.params.sequence),
        number(request.headers['x-caption-started-at']), request.body, discontinuity === '1');
    }));
}
