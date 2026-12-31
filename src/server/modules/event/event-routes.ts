import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CaptionTranscript } from '../../../contracts/captions.ts';
import type { EventAutoReflectionNotice, EventSegment } from '../../../contracts/event.ts';
import type { ClusterQuestionInput } from './event-reflection-service.ts';
import { EventError, type createEventStore } from './event-store.ts';
import { ReflectionError, type createEventReflectionService } from './event-reflection-service.ts';

type Store = ReturnType<typeof createEventStore>;
type Service = ReturnType<typeof createEventReflectionService>;
type MeetingInfo = NonNullable<ReturnType<EventRouteDependencies['readMeeting']>>;
type Params = { Params: { id: string } };
type SegmentParams = { Params: { id: string; segmentId: string } };
type ReflectionParams = { Params: { id: string; reflectionId: string } };
type CommentParams = { Params: { id: string; commentId: string } };

export interface EventRouteDependencies {
  readMeeting: (id: string) => { topic: string; speaker: string; phase?: string } | null;
  readFinalized: (id: string, afterMs: number, limit: number) => CaptionTranscript;
  /** 高频问题（精确文本聚合 + 去重支持人数），由既有互动存储提供。 */
  frequentQuestions: (id: string, offset: number) => { groups: Array<{ text: string; participantCount: number; questionId?: string }>; hasMore: boolean; revision: number };
  /** 全量问题原文，供 AI 语义聚类。 */
  audienceQuestions: (id: string) => ClusterQuestionInput[];
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (error instanceof EventError || error instanceof ReflectionError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message, requestId: reply.request.id });
    }
    throw error;
  }
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new EventError(400, 'INVALID_REQUEST', '请求内容无效。');
  }
  return body as Record<string, unknown>;
}

export function registerEventRoutes(app: FastifyInstance, store: Store, service: Service, deps: EventRouteDependencies) {
  const prefix = '/api/events/:id';
  const meeting = (id: string) => {
    const found = deps.readMeeting(id);
    if (!found) throw new EventError(404, 'MEETING_NOT_FOUND', '找不到这场活动。');
    return found;
  };

  async function generateDraft(meetingId: string, info: MeetingInfo,
    segment: EventSegment | null, kind: 'segment' | 'day') {
    const transcript = deps.readFinalized(meetingId, 0, 400).segments.map(item => item.text);
    const audienceQuestions = deps.frequentQuestions(meetingId, 0).groups.map(group => group.text);
    const generated = await service.generate({
      meetingTopic: info.topic, segmentTitle: segment?.title ?? '现场分享', speaker: segment?.speaker || info.speaker,
      transcript, audienceQuestions,
    });
    return store.createReflection(meetingId, {
      segmentId: segment?.id ?? null, kind, content: generated.content, source: generated.source,
    });
  }

  /** 环节结束自动生成草稿；永不自动上屏，失败如实回报，不阻断环节切换。 */
  async function afterSegmentEnd(meetingId: string, info: MeetingInfo,
    ended: EventSegment | null): Promise<EventAutoReflectionNotice> {
    if (!ended || !store.screen(meetingId).autoReflection || store.hasReflectionForSegment(meetingId, ended.id)) {
      return { status: 'skipped' };
    }
    let notice: EventAutoReflectionNotice;
    try {
      const reflection = await generateDraft(meetingId, info, ended, 'segment');
      notice = { status: 'generated', reflectionId: reflection.id };
    } catch (error) {
      notice = { status: 'failed', message: error instanceof Error ? error.message : '自动生成未成功，请手动重试。' };
    }
    store.setAutoReflectionNotice(meetingId, notice);
    return notice;
  }

  app.get<Params>(prefix + '/state', (request, reply) => respond(reply, () => {
    meeting(request.params.id);
    const state = store.state(request.params.id);
    return {
      ...state,
      frequent: deps.frequentQuestions(request.params.id, 0).groups,
    };
  }));

  app.post<Params>(prefix + '/segments', (request, reply) => respond(reply, () => {
    meeting(request.params.id);
    return store.addSegment(request.params.id, bodyObject(request.body));
  }));

  app.patch<SegmentParams>(prefix + '/segments/:segmentId',
    (request, reply) => respond(reply, () => {
      meeting(request.params.id);
      return store.updateSegment(request.params.id, request.params.segmentId, bodyObject(request.body));
    }));

  app.post<SegmentParams>(prefix + '/segments/:segmentId/activate',
    (request, reply) => respond(reply, async () => {
      const info = meeting(request.params.id);
      const previousId = store.screen(request.params.id).activeSegmentId;
      const previous = store.segments(request.params.id).find(item => item.id === previousId) ?? null;
      const next = store.activateSegment(request.params.id, request.params.segmentId);
      const notice = await afterSegmentEnd(request.params.id, info, previous);
      return { ...next, autoReflectionNotice: notice };
    }));

  app.post<Params>(prefix + '/segments/finish', (request, reply) => respond(reply, async () => {
    const info = meeting(request.params.id);
    const activeId = store.screen(request.params.id).activeSegmentId;
    const ended = store.segments(request.params.id).find(item => item.id === activeId) ?? null;
    const next = store.finishActiveSegment(request.params.id);
    const notice = await afterSegmentEnd(request.params.id, info, ended);
    return { ...next, autoReflectionNotice: notice };
  }));

  app.patch<Params>(prefix + '/screen', (request, reply) => respond(reply, () => {
    meeting(request.params.id);
    return store.setScreen(request.params.id, bodyObject(request.body));
  }));

  /** 生成当前环节（或当天汇总）的 AI 共学感悟草稿；必须经后台确认才上屏。 */
  app.post<Params>(prefix + '/reflections/generate', (request, reply) => respond(reply, async () => {
    const info = meeting(request.params.id);
    const body = bodyObject(request.body);
    const kind = body.kind === 'day' ? 'day' : 'segment';
    const segments = store.segments(request.params.id);
    const activeId = typeof body.segmentId === 'string' ? body.segmentId : store.screen(request.params.id).activeSegmentId;
    const segment = segments.find(item => item.id === activeId) ?? null;
    return generateDraft(request.params.id, info, segment, kind);
  }));

  app.post<ReflectionParams>(prefix + '/reflections/:reflectionId/confirm', (request, reply) => respond(reply, () => {
    meeting(request.params.id);
    const body = bodyObject(request.body);
    return store.confirmReflection(request.params.id, request.params.reflectionId, body.publish === true);
  }));

  /** 对当前问题做语义聚类与共性提炼；结果供后台确认后用于大屏互动区。 */
  app.post<Params>(prefix + '/reflections/cluster', (request, reply) => respond(reply, async () => {
    meeting(request.params.id);
    const activeId = store.screen(request.params.id).activeSegmentId;
    const segment = store.segments(request.params.id).find(item => item.id === activeId) ?? null;
    const clusters = await service.clusterQuestions(deps.audienceQuestions(request.params.id), segment?.title ?? '现场互动');
    return store.saveClusters(request.params.id, clusters, segment?.id ?? null);
  }));

  app.post<Params>(prefix + '/comments', (request, reply) => respond(reply, () => {
    meeting(request.params.id);
    return store.addComment(request.params.id, bodyObject(request.body));
  }));

  app.patch<CommentParams>(prefix + '/comments/:commentId',
    (request, reply) => respond(reply, () => {
      meeting(request.params.id);
      const body = bodyObject(request.body);
      if (typeof body.hidden !== 'boolean') throw new EventError(400, 'INVALID_REQUEST', '评论显示状态无效。');
      return store.setCommentHidden(request.params.id, request.params.commentId, body.hidden);
    }));
}
