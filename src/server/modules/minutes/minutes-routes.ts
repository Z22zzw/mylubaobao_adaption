import type { FastifyInstance, FastifyReply } from 'fastify';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { MinutesError, type createMinutesService } from './minutes-service.ts';

type Params = { Params: { id: string } };
type SkipRetryParams = { Params: { id: string; sequence: string } };
const path = '/api/meetings/:id/minutes';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function invalid(message: string): never {
  throw new MinutesError(400, 'INVALID_MINUTES_REQUEST', message);
}

function meetingId(id: string): string {
  if (!uuid.test(id)) invalid('会议编号无效。');
  return id;
}

function selectedProvider(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !('providerId' in body)) {
    invalid('请选择本场纪要模型。');
  }
  const { providerId } = body;
  if (providerId !== null && (typeof providerId !== 'string' || !uuid.test(providerId))) invalid('模型配置编号无效。');
  return providerId;
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (!(error instanceof MinutesError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
    });
  }
}

export function registerMinutesRoutes(app: FastifyInstance, minutes: ReturnType<typeof createMinutesService>,
  phase: (id: string) => MeetingPhase | undefined, finishCaptions: (id: string) => Promise<void>) {
  app.get<Params>(path, (request, reply) => respond(reply, () => minutes.status(meetingId(request.params.id))));
  app.get<Params>(path + '/diagnostics', (request, reply) => respond(reply, () => minutes.diagnostics(meetingId(request.params.id))));
  app.patch<Params>(path, (request, reply) => respond(reply, () =>
    minutes.configure(meetingId(request.params.id), selectedProvider(request.body))));
  app.post<Params>(path + '/retry', (request, reply) => respond(reply, async () => {
    if (request.body !== undefined) invalid('重试请求不需要额外参数。');
    const id = meetingId(request.params.id);
    if (minutes.generationAvailable && phase(id) === 'ended') await finishCaptions(id);
    return minutes.retry(id);
  }));
  app.get<Params>(path + '/skips', (request, reply) => respond(reply, () =>
    ({ skips: minutes.listSkips(meetingId(request.params.id)) })));
  app.post<SkipRetryParams>(path + '/skips/:sequence/retry', (request, reply) => respond(reply, async () => {
    if (request.body !== undefined) invalid('恢复跳过窗口不需要额外参数。');
    const sequence = Number(request.params.sequence);
    if (!Number.isInteger(sequence) || sequence < 1) invalid('跳过记录编号无效。');
    return minutes.retrySkip(meetingId(request.params.id), sequence);
  }));
}
