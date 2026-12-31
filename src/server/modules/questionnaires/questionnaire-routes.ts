/**
 * 管理端 / 教务组问卷接口：
 * - 管理员：AI 代写草稿、发布、撤回、列表（GET 同时放行教务组）；
 * - 结果与导出（GET）管理员与教务组均可读；写接口仅管理员（教务组被 staffAllowedRoute 挡在 403）。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { QuestionnaireError, type QuestionnaireStore } from './questionnaire-store.ts';
import type { QuestionnaireDraftService } from './questionnaire-ai.ts';
import { readQuestionnaireDraftRequest } from './questionnaire-draft.ts';
import { questionnaireExportFileName, questionnaireWorkbook } from './questionnaire-export.ts';

type MeetingParams = { Params: { id: string } };
type QuestionnaireParams = { Params: { qid: string } };

function respond(reply: FastifyReply, work: () => unknown, status = 200) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.code(status).send(work());
  } catch (error) {
    if (error instanceof QuestionnaireError) {
      return reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        retryable: error.statusCode >= 500,
        requestId: reply.request.id,
        ...(error.details?.length ? { errors: error.details } : {}),
      });
    }
    throw error;
  }
}

function sendXlsx(reply: FastifyReply, bytes: Buffer, fileName: string) {
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return reply.header('Cache-Control', 'no-store')
    .header('Content-Disposition', `attachment; filename="questionnaire.xlsx"; filename*=UTF-8''${encoded}`)
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .send(bytes);
}

function readAiMeta(value: unknown): { model: string; promptVersion: string; topic: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const pick = (key: string, max: number) => typeof record[key] === 'string' ? [...record[key]].slice(0, max).join('') : '';
  return { model: pick('model', 80), promptVersion: pick('promptVersion', 40), topic: pick('topic', 80) };
}

export function registerQuestionnaireRoutes(
  app: FastifyInstance,
  store: QuestionnaireStore,
  drafts: QuestionnaireDraftService | undefined,
  options: { meetingExists: (meetingId: string) => boolean },
) {
  const requireMeeting = (meetingId: string) => {
    if (!options.meetingExists(meetingId)) {
      throw new QuestionnaireError(404, 'MEETING_NOT_FOUND', '找不到这场会议。');
    }
  };

  // AI 代写草稿：只返回草稿不落库（草稿留在控台编辑器，发布时才落库并带 ai 元信息）。
  app.post<MeetingParams>('/api/meetings/:id/questionnaires/draft', { bodyLimit: 8 * 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const abort = new AbortController();
    const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
    reply.raw.once('close', onClose);
    try {
      requireMeeting(request.params.id);
      const parsed = readQuestionnaireDraftRequest(request.body);
      if (!parsed.ok) throw new QuestionnaireError(400, 'INVALID_REQUEST', parsed.message);
      if (!drafts) {
        throw new QuestionnaireError(503, 'QUESTIONNAIRE_AI_UNAVAILABLE', '还没有配置千问 Token Plan Key，不能使用 AI 代写。');
      }
      const result = await drafts.generate(request.params.id, parsed.value, abort.signal);
      return reply.code(201).send(result);
    } catch (error) {
      if (error instanceof QuestionnaireError) {
        return reply.code(error.statusCode).send({
          code: error.code,
          message: error.message,
          retryable: error.statusCode >= 500,
          requestId: request.id,
        });
      }
      throw error;
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.get<MeetingParams>('/api/meetings/:id/questionnaires', (request, reply) => respond(reply, () => {
    requireMeeting(request.params.id);
    return { questionnaires: store.list(request.params.id) };
  }));

  app.post<MeetingParams>('/api/meetings/:id/questionnaires', { bodyLimit: 32 * 1024 }, (request, reply) => respond(reply, () => {
    requireMeeting(request.params.id);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new QuestionnaireError(400, 'INVALID_REQUEST', '问卷内容格式无效。');
    }
    const record = body as Record<string, unknown>;
    const source = record.source === 'ai' ? 'ai' : 'manual';
    const aiMeta = source === 'ai' ? readAiMeta(record.ai) : null;
    const summary = store.publish(request.params.id, {
      title: record.title,
      description: record.description,
      questions: record.questions,
    }, { source, aiMeta }, Date.now());
    return { questionnaire: summary, questionnaires: store.list(request.params.id) };
  }, 201));

  app.delete<MeetingParams & QuestionnaireParams>('/api/meetings/:id/questionnaires/:qid', (request, reply) => respond(reply, () => {
    requireMeeting(request.params.id);
    store.withdraw(request.params.id, request.params.qid, Date.now());
    return { questionnaires: store.list(request.params.id) };
  }));

  app.get<QuestionnaireParams>('/api/questionnaires/:qid/results', (request, reply) => respond(reply, () =>
    store.results(request.params.qid)));

  app.get<QuestionnaireParams>('/api/questionnaires/:qid/export', (request, reply) => {
    try {
      const table = store.exportTable(request.params.qid);
      return sendXlsx(reply, questionnaireWorkbook(table), questionnaireExportFileName(table.results.questionnaire.title));
    } catch (error) {
      if (error instanceof QuestionnaireError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message, retryable: false, requestId: request.id });
      }
      throw error;
    }
  });
}
