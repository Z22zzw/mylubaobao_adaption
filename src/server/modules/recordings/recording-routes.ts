import type { FastifyInstance, FastifyReply } from 'fastify';
import { recordingLimits } from '../../../contracts/recording.ts';
import { MeetingStoreError, type createMeetingStore } from '../meetings/meeting-service.ts';
import { recordingAudio } from './recording-audio.ts';
import { RecordingError, type createRecordingStore } from './recording-store.ts';

type Store = ReturnType<typeof createRecordingStore>;
type IdParams = { Params: { id: string } };
type ChunkParams = { Params: { id: string; sequence: string } };
const prefix = '/api/meetings/:id/recording';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function invalid(message: string): never {
  throw new RecordingError(400, 'INVALID_RECORDING_REQUEST', message);
}

function recordingId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) invalid('会议或录音窗口编号无效。');
  return value;
}

function integer(value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) invalid('录音代次、时点或分段编号无效。');
  return value;
}

function decimal(value: unknown, min: number): number {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) invalid('录音代次、时点或分段编号无效。');
  return integer(Number(value), min);
}

function fields(body: unknown, names: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== names.length ||
      !names.every(name => Object.hasOwn(body, name))) invalid('录音请求内容无效。');
  return body as Record<string, unknown>;
}

function respond(reply: FastifyReply, action: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(action());
  } catch (error) {
    if (!(error instanceof RecordingError || error instanceof MeetingStoreError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
    });
  }
}

export function registerRecordingRoutes(app: FastifyInstance, store: Store, meetings: ReturnType<typeof createMeetingStore>,
  assertAudioOwner?: (meetingId: string, ownerId: string) => void) {
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.get<IdParams>(prefix, (request, reply) => respond(reply, () => {
    const owner = request.headers['x-recording-owner'];
    return store.status(recordingId(request.params.id), owner === undefined ? undefined : recordingId(owner));
  }));
  app.post<IdParams>(prefix + '/start', (request, reply) => respond(reply, () => {
    const { ownerId } = fields(request.body, ['ownerId']);
    const meetingId = recordingId(request.params.id);
    const owner = recordingId(ownerId);
    assertAudioOwner?.(meetingId, owner);
    return store.start(meetingId, owner);
  }));
  app.post<IdParams>(prefix + '/heartbeat', (request, reply) => respond(reply, () => {
    const { ownerId, generation } = fields(request.body, ['ownerId', 'generation']);
    return store.heartbeat(recordingId(request.params.id), recordingId(ownerId), integer(generation, 1));
  }));
  // 另一个窗口卡住时强制收回控制权；调用方随后自己走 /start，不在这里替它开录。
  app.post<IdParams>(prefix + '/takeover', (request, reply) => respond(reply, () =>
    store.takeover(recordingId(request.params.id))));
  app.post<IdParams>(prefix + '/stop', (request, reply) => respond(reply, () => {
    const { ownerId, generation, reason } = fields(request.body, ['ownerId', 'generation', 'reason']);
    if (reason !== 'manual' && reason !== 'transition' && reason !== 'interrupted') invalid('录音停止原因无效。');
    return store.stop(recordingId(request.params.id), recordingId(ownerId), integer(generation, 1), reason);
  }));
  app.put<ChunkParams>(prefix + '/chunks/:sequence', { bodyLimit: recordingLimits.maxChunkBytes },
    (request, reply) => respond(reply, () => {
      if (!Buffer.isBuffer(request.body)) invalid('请提交 PCM 原始音频段。');
      const initialGap = request.headers['x-recording-initial-gap-ms'];
      return store.append(recordingId(request.params.id), {
        ownerId: recordingId(request.headers['x-recording-owner']),
        generation: decimal(request.headers['x-recording-generation'], 1),
        sequence: decimal(request.params.sequence, 0),
        startedAt: decimal(request.headers['x-recording-started-at'], 1),
        initialGapMs: initialGap === undefined ? 0 : decimal(initialGap, 1),
      }, request.body);
    }));
  app.route<IdParams>({
    method: ['GET', 'HEAD'], url: prefix + '/audio', exposeHeadRoute: false,
    handler: (request, reply) => respond(reply, () => {
      const id = recordingId(request.params.id);
      meetings.readArchive(id);
      return recordingAudio(store, id, request, reply);
    }),
  });
}
