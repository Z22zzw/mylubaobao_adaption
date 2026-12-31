import { isIPv4 } from 'node:net';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ClassworkStatus } from '../../../contracts/assignments.ts';
import type { InteractionDisplay, InteractionEntry, PdfPageSelection, VideoPlaybackSample } from '../../../contracts/interaction.ts';
import { AssignmentError } from '../assignments/assignment-store.ts';
import type { createClassworkSession } from '../assignments/classwork-session.ts';
import type { InteractionBotApi } from './interaction-bot.ts';
import { InteractionError, type createInteractionStore } from './interaction-store.ts';
import { renderJoinQr } from './join-qr.ts';
import type { createLanInteraction } from './lan-interaction.ts';
import { readFields } from './participant-core.ts';
import { createPublicInteraction } from './public-interaction.ts';
import { maxVideoPosition } from './video-playback.ts';

type MeetingParams = { Params: { id: string } };
const videoFields = ['entryVersion', 'assetId', 'grantId', 'sourceId', 'sequence', 'position', 'playing', 'release'] as const;
const pdfFields = ['entryVersion', 'assetId', 'grantId', 'page', 'expectedVersion', 'sourceId', 'sequence'] as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function numericParameter(value: unknown, minimum: number) {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new InteractionError(400, 'INVALID_SEQUENCE', '问题序号或分页参数无效。');
  }
  return parsed;
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (!(error instanceof InteractionError || error instanceof AssignmentError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      retryable: error.statusCode >= 500,
      requestId: reply.request.id,
    });
  }
}

function invalidClassworkRequest(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查随堂作业设置或所选学生。');
}

function classworkStatus(classwork: ReturnType<typeof createClassworkSession>): ClassworkStatus {
  const publications = classwork.publications();
  return { enabled: classwork.enabled(), ...(publications[0] ? { publication: publications[0] } : {}), publications };
}

function invalidTranscriptShare(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查会议实录分享设置。');
}

function invalidLearnerSetting(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查学习生设置。');
}

function invalidCourseFollow(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查课件跟随设置。');
}

function invalidMobileCourseSharing(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查手机端课件共享设置。');
}

function invalidRaiseSetting(): never {
  throw new InteractionError(400, 'INVALID_REQUEST', '请检查举手提问设置。');
}

function videoPlaybackBody(body: unknown): VideoPlaybackSample {
  const invalid = (): never => { throw new InteractionError(400, 'INVALID_VIDEO_PLAYBACK', '请检查视频同步状态。'); };
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== videoFields.length ||
      !videoFields.every(key => Object.hasOwn(body, key))) invalid();
  const { entryVersion, assetId, grantId, sourceId, sequence, position, playing, release } = body as Record<string, unknown>;
  if (typeof entryVersion !== 'string' || !uuid.test(entryVersion) || typeof assetId !== 'string' || !uuid.test(assetId) ||
      typeof grantId !== 'string' || !uuid.test(grantId) ||
      typeof sourceId !== 'string' || !uuid.test(sourceId) || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) ||
      sequence < 1 || typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > maxVideoPosition ||
      typeof playing !== 'boolean' || typeof release !== 'boolean') {
    return invalid();
  }
  return { entryVersion, assetId, grantId, sourceId, sequence, position, playing, release };
}

function pdfPageBody(body: unknown): PdfPageSelection {
  const invalid = (): never => { throw new InteractionError(400, 'INVALID_PAGE', '请检查 PDF 页码和课件信息。'); };
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== pdfFields.length ||
      !pdfFields.every(key => Object.hasOwn(body, key))) invalid();
  const { entryVersion, assetId, grantId, page, expectedVersion, sourceId, sequence } = body as Record<string, unknown>;
  if (typeof entryVersion !== 'string' || !uuid.test(entryVersion) || typeof assetId !== 'string' || !uuid.test(assetId) ||
      typeof grantId !== 'string' || !uuid.test(grantId) || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 ||
      typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      typeof sourceId !== 'string' || !uuid.test(sourceId) || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    return invalid();
  }
  return { entryVersion, assetId, grantId, page, expectedVersion, sourceId, sequence };
}

function entryBody(body: unknown, field: 'enabled' | 'publicationId', invalid: () => never) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, 'entryVersion') || !Object.hasOwn(body, field)) invalid();
  const value = body as Record<string, unknown>;
  if (typeof value.entryVersion !== 'string') invalid();
  return { entryVersion: value.entryVersion, value: value[field] };
}

function enabledEntryBody(body: unknown, invalid: () => never) {
  const { value: enabled, entryVersion } = entryBody(body, 'enabled', invalid);
  if (typeof enabled !== 'boolean') invalid();
  return { enabled, entryVersion };
}

type SharingInteraction = Pick<ReturnType<typeof createLanInteraction>,
  'snapshot' | 'setTranscriptShare' | 'setLearnerEnabled' | 'setCourseFollowing' | 'setMobileCourseSharing' | 'setRaiseEnabled'> & {
  /** 云端公网入口共用的随堂作业会话；本机走 lan.classwork。 */
  classwork?: (meetingId: string, entryVersion?: string) => ReturnType<ReturnType<typeof createLanInteraction>['classwork']>;
  /** 管理员手动释放学生登录绑定；缺省回退 lan.releaseStudent。 */
  releaseStudent?: (meetingId: string, studentId: string) => number;
};

type PublicEntryInteraction = {
  entry: (meetingId: string) => InteractionEntry | null;
  snapshot: (meetingId: string) => object;
  start: (meetingId: string, code?: string) => Promise<InteractionEntry>;
  stop: (meetingId: string) => Promise<void>;
};

export function registerInteractionRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createInteractionStore>,
  lan: ReturnType<typeof createLanInteraction>,
  publicInteraction: PublicEntryInteraction = createPublicInteraction(store),
  sharing: SharingInteraction | undefined = undefined,
  bot: InteractionBotApi | undefined = undefined,
  voiceWake: { display(id: string): InteractionDisplay['voiceCommand'] } | undefined = undefined,
) {
  const path = '/api/meetings/:id/interaction';
  // 云端公网入口下，共享开关与状态读写走 public 对象（与手机端同一 invitation）；
  // 本机局域网入口保持走 lan 对象。未显式传入时沿用 lan。
  const share = sharing ?? lan;
  const classworkFor = (meetingId: string, entryVersion?: string) =>
    share.classwork ? share.classwork(meetingId, entryVersion) : lan.classwork(meetingId, entryVersion);
  const entrySnapshot = (id: string) => {
    const state = share.snapshot(id);
    return publicInteraction.entry(id) ? { ...state, publicEntryOpen: true } : state;
  };
  app.get('/api/interaction/interfaces', (_request, reply) => respond(reply, () => ({ interfaces: lan.interfaces() })));
  app.get<MeetingParams>(path + '/entry', (request, reply) => respond(reply, () => entrySnapshot(request.params.id)));
  app.post<MeetingParams>(path + '/entry', (request, reply) => respond(reply, async () => {
    const body = request.body as { address?: unknown } | null;
    if (!body || Object.keys(body).length !== 1 || typeof body.address !== 'string' || !isIPv4(body.address)) {
      throw new InteractionError(400, 'INTERACTION_ADDRESS', '请选择当前主机可用的局域网地址。');
    }
    await lan.start(request.params.id, body.address);
    return entrySnapshot(request.params.id);
  }));
  app.delete<MeetingParams>(path + '/entry', (request, reply) => respond(reply, async () => {
    await lan.stop(request.params.id);
    return entrySnapshot(request.params.id);
  }));
  app.get<MeetingParams>(path + '/public-entry', (request, reply) => respond(reply, () => publicInteraction.snapshot(request.params.id)));
  app.post<MeetingParams>(path + '/public-entry', (request, reply) => respond(reply, async () => {
    // 平台网关转发会剥离 query，前端把地址栏的 sharecode 放进 POST body 透传；
    // 严格校验格式，避免把任意内容拼进入口 URL。
    const body = request.body as { sharecode?: unknown } | null;
    const sharecode = body && typeof body.sharecode === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.sharecode)
      ? body.sharecode : undefined;
    await publicInteraction.start(request.params.id, sharecode);
    return publicInteraction.snapshot(request.params.id);
  }));
  app.delete<MeetingParams>(path + '/public-entry', (request, reply) => respond(reply, async () => {
    await publicInteraction.stop(request.params.id);
    return publicInteraction.snapshot(request.params.id);
  }));
  app.patch<MeetingParams>(path + '/transcript-share', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidTranscriptShare);
    return share.setTranscriptShare(request.params.id, entryVersion, enabled);
  }));
  app.patch<MeetingParams>(path + '/learner', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidLearnerSetting);
    return share.setLearnerEnabled(request.params.id, entryVersion, enabled);
  }));
  app.patch<MeetingParams>(path + '/course-follow', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidCourseFollow);
    return share.setCourseFollowing(request.params.id, entryVersion, enabled);
  }));
  app.patch<MeetingParams>(path + '/mobile-course-share', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidMobileCourseSharing);
    return share.setMobileCourseSharing(request.params.id, entryVersion, enabled);
  }));
  // 举手提问开关：持久化在互动入口设置（默认关）；关闭后手机新举手返回 403，画布立即隐藏举手区。
  app.patch<MeetingParams>(path + '/raise', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidRaiseSetting);
    return share.setRaiseEnabled(request.params.id, entryVersion, enabled);
  }));
  // 控台清空举手：队列标记为 cleared 保留记录，不删除审计；结束后的会议只读。
  app.delete<MeetingParams>(path + '/raises', (request, reply) => respond(reply, () => ({
    cleared: store.clearRaises(request.params.id),
  })));
  // 控台手动释放某学生的登录绑定（该学生换手机/旧手机丢失时使用）：被释放的手机回到未选本人状态。
  app.post<MeetingParams>(path + '/students/release', { bodyLimit: 8 * 1024 }, (request, reply) => respond(reply, () => {
    const body = request.body as { studentId?: unknown } | null;
    if (!body || typeof body.studentId !== 'string' || !uuid.test(body.studentId)) {
      throw new InteractionError(400, 'INVALID_REQUEST', '请检查要释放的学生。');
    }
    const release = share.releaseStudent ?? lan.releaseStudent;
    return { released: release(request.params.id, body.studentId) };
  }));
  app.patch<MeetingParams>(path + '/video-playback', (request, reply) => respond(reply, () =>
    lan.publishVideoPlayback(request.params.id, videoPlaybackBody(request.body))));
  app.patch<MeetingParams>(path + '/pdf-page', (request, reply) => respond(reply, async () => {
    const selection = pdfPageBody(request.body);
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    reply.raw.once('close', abort);
    try {
      return await lan.publishPdfPage(request.params.id, selection, disconnect.signal);
    } finally {
      reply.raw.off('close', abort);
    }
  }));
  app.get<MeetingParams & { Querystring: { entryVersion?: string } }>(path + '/classwork', (request, reply) =>
    respond(reply, () => classworkStatus(classworkFor(request.params.id, request.query.entryVersion))));
  app.patch<MeetingParams>(path + '/classwork', (request, reply) => respond(reply, () => {
    const { enabled, entryVersion } = enabledEntryBody(request.body, invalidClassworkRequest);
    const classwork = classworkFor(request.params.id, entryVersion);
    classwork.setEnabled(enabled);
    return classworkStatus(classwork);
  }));
  app.post<MeetingParams>(path + '/classwork/publication', { bodyLimit: 32 * 1024 }, (request, reply) => respond(reply, () => {
    const { entryVersion, title, instructions } = readFields(request.body, ['entryVersion', 'title', 'instructions'], '请检查作业题目和要求。');
    if (typeof entryVersion !== 'string' || !uuid.test(entryVersion)) invalidClassworkRequest();
    const classwork = classworkFor(request.params.id, entryVersion);
    classwork.publish(title, instructions);
    return classworkStatus(classwork);
  }));
  app.delete<MeetingParams>(path + '/classwork/publication', (request, reply) => respond(reply, () => {
    const { value: publicationId, entryVersion } = entryBody(request.body, 'publicationId', invalidClassworkRequest);
    const classwork = classworkFor(request.params.id, entryVersion);
    classwork.withdraw(publicationId);
    return classworkStatus(classwork);
  }));
  app.get<MeetingParams & { Querystring: { version?: string } }>(path + '/qr', (request, reply) => respond(reply, () => {
    const entry = lan.entry(request.params.id);
    const { version } = request.query;
    if (!entry || (version !== undefined && version !== entry.qrVersion)) {
      throw new InteractionError(404, 'INTERACTION_CLOSED', '该二维码已失效，请使用本场最新入口。');
    }
    const svg = renderJoinQr(entry.url);
    reply.type('image/svg+xml; charset=utf-8');
    return svg;
  }));
  app.get<MeetingParams & { Querystring: { version?: string } }>(path + '/public-qr', (request, reply) => respond(reply, () => {
    const entry = publicInteraction.entry(request.params.id);
    if (!entry || request.query.version !== entry.qrVersion) {
      throw new InteractionError(404, 'INTERACTION_CLOSED', '该二维码已失效，请使用本场最新公网入口。');
    }
    reply.type('image/svg+xml; charset=utf-8');
    return renderJoinQr(entry.url);
  }));
  app.get<MeetingParams & { Querystring: { after?: string } }>(path + '/questions', (request, reply) => respond(reply, () => {
    return store.list(request.params.id, numericParameter(request.query.after ?? '0', 0));
  }));
  // 互动展示：默认展示全部提问与心得，讲台只读轮询；控台设置置顶与隐藏清单。
  // 语音唤醒的只读状态随展示一起下发（不落库、过期自动省略），画布轻提示与控台状态行共用。
  app.get<MeetingParams>(path + '/display', (request, reply) => respond(reply, () => {
    const base = store.display(request.params.id);
    const voiceCommand = voiceWake?.display(request.params.id);
    return voiceCommand ? { ...base, voiceCommand } : base;
  }));
  app.put<MeetingParams>(path + '/director', { bodyLimit: 32 * 1024 }, (request, reply) => respond(reply, () => {
    const body = request.body as { pinned?: unknown; hidden?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
        !Array.isArray(body.pinned) || !Array.isArray(body.hidden)) {
      throw new InteractionError(400, 'INVALID_DIRECTOR', '请检查置顶或隐藏内容。');
    }
    return store.setDirector(request.params.id, { pinned: body.pinned, hidden: body.hidden });
  }));
  app.get<MeetingParams>(path + '/feed', (request, reply) => respond(reply, () => {
    const base = store.feed(request.params.id);
    const voiceCommand = voiceWake?.display(request.params.id);
    return voiceCommand ? { ...base, voiceCommand } : base;
  }));
  // AI 学伴为内化能力：只读快照（可用性 / 模型 / 最近动态），不再提供开关、改名或子开关配置。
  app.get<MeetingParams>(path + '/bot', (request, reply) => respond(reply, () => {
    if (!bot) throw new InteractionError(503, 'BOT_UNAVAILABLE', 'AI 学伴暂不可用。');
    store.visibleReadMeeting(request.params.id);
    return bot.snapshot(request.params.id);
  }));
  // 语音指挥 / 控台按钮：让鲁宝宝回答指定提问（或某位举手同学的最新提问）。
  // 只接收目标 id，不接收识别文本；已有回复直接复用；回答举手者后把举手标记为已回应。
  app.post<MeetingParams>(path + '/bot/answer', { bodyLimit: 8 * 1024 }, (request, reply) => respond(reply, async () => {
    if (!bot) throw new InteractionError(503, 'BOT_UNAVAILABLE', 'AI 学伴暂不可用。');
    const meeting = store.visibleReadMeeting(request.params.id);
    if (meeting.phase !== 'running') {
      throw new InteractionError(409, 'INTERACTION_NOT_RUNNING', '上课中才能让鲁宝宝回答问题。');
    }
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new InteractionError(400, 'INVALID_BOT_ANSWER', '请检查要回答的提问。');
    }
    const keys = Object.keys(body);
    const questionId = (body as { questionId?: unknown }).questionId;
    const participantId = (body as { participantId?: unknown }).participantId;
    if (keys.length !== 1 || (keys[0] !== 'questionId' && keys[0] !== 'participantId')) {
      throw new InteractionError(400, 'INVALID_BOT_ANSWER', '请检查要回答的提问。');
    }
    let targetQuestionId: string;
    let owner: string | null = null;
    if (keys[0] === 'questionId') {
      if (typeof questionId !== 'string' || !uuid.test(questionId)) {
        throw new InteractionError(400, 'INVALID_BOT_ANSWER', '请检查要回答的提问。');
      }
      targetQuestionId = questionId;
    } else {
      if (typeof participantId !== 'string' || !uuid.test(participantId)) {
        throw new InteractionError(400, 'INVALID_BOT_ANSWER', '请检查要回答的提问。');
      }
      const question = store.latestOwnQuestion(request.params.id, participantId);
      if (!question) {
        throw new InteractionError(404, 'RAISER_NO_QUESTION', '这位举手同学还没有提问，鲁宝宝不会凭空编造问题。');
      }
      targetQuestionId = question.id;
      owner = participantId;
    }
    const result = await bot.replyToQuestion(request.params.id, targetQuestionId, { trigger: 'voice' });
    if (result.status !== 'failed') {
      const raiser = owner ?? store.questionOwner(request.params.id, targetQuestionId);
      if (raiser) store.answeredRaise(request.params.id, raiser);
    }
    return result;
  }));
  // 随堂心得留言墙：全量手机原文（过滤脏话/敏感政治，保留问候语），最新在前，附提问/心得分类 kind。
  // limit 供结束页作业卡片读取全量互动（默认 60，上限 2000）。
  app.get<MeetingParams & { Querystring: { limit?: string } }>(path + '/reflections', (request, reply) => respond(reply, () => ({
    items: store.reflectionStream(request.params.id,
      request.query.limit === undefined ? undefined : Math.min(numericParameter(request.query.limit, 1), 2000)),
  })));
  app.get<MeetingParams & { Querystring: { surface?: string } }>(path + '/danmaku', (request, reply) => respond(reply, () => {
    const { surface } = request.query;
    if (surface !== 'display' && surface !== 'mobile') {
      throw new InteractionError(400, 'INVALID_SURFACE', '请选择演示或手机端画布。');
    }
    return { playback: lan.playback(request.params.id, surface) };
  }));
  app.get<MeetingParams & { Querystring: { offset?: string } }>(path + '/frequent', (request, reply) => respond(reply, () => {
    return store.frequentQuestions(request.params.id, numericParameter(request.query.offset ?? '0', 0));
  }));
  app.get<{ Params: { id: string; firstSequence: string }; Querystring: { after?: string } }>(
    path + '/frequent/:firstSequence/sources', (request, reply) => respond(reply, () => {
      const firstSequence = numericParameter(request.params.firstSequence, 1);
      return store.frequentSources(request.params.id, firstSequence, numericParameter(request.query.after ?? '0', 0));
    }),
  );
}
