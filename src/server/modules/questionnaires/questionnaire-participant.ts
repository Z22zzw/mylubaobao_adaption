/**
 * 手机端问卷接口（本机局域网入口与云端公网入口共用同一份实现，避免两套守卫漂移）：
 * - GET  /api/participant/questionnaires/:qid          取题面（仅已发布；已提交时附带本人作答回显）
 * - POST /api/participant/questionnaires/:qid/responses 提交（仅上课中 + 已绑定名单学生，一人一份）
 *
 * 写入门槛与随堂作业一致：课间 409 INTERACTION_PAUSED、结束/未开始 410 INTERACTION_ENDED、未绑定 403 CLASSWORK_UNBOUND。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { QuestionnaireError, type QuestionnaireStore } from './questionnaire-store.ts';

export interface ParticipantQuestionnaireIdentity {
  participantId: string;
  /** 已绑定名单学生 id；未绑定为 null。 */
  studentId: string | null;
  name: string;
  className: string;
}

export interface ParticipantQuestionnaireOptions {
  store: QuestionnaireStore;
  meetingId: () => string;
  phase: () => 'draft' | 'running' | 'paused' | 'ended';
  authenticate: (request: FastifyRequest) => ParticipantQuestionnaireIdentity;
  now?: () => number;
}

function sendFailure(reply: FastifyReply, error: unknown) {
  if (error instanceof QuestionnaireError) {
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      ...(error.details?.length ? { errors: error.details } : {}),
    });
  }
  throw error;
}

export function registerParticipantQuestionnaireRoutes(app: FastifyInstance, options: ParticipantQuestionnaireOptions) {
  const now = options.now ?? Date.now;

  app.get<{ Params: { qid: string } }>('/api/participant/questionnaires/:qid', (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const identity = options.authenticate(request);
      const detail = options.store.detailForParticipant(options.meetingId(), request.params.qid, identity.participantId);
      if (!detail) throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '找不到这份问卷，或它已撤回。');
      return reply.send(detail);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  app.post<{ Params: { qid: string } }>('/api/participant/questionnaires/:qid/responses', { bodyLimit: 64 * 1024 }, (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const identity = options.authenticate(request);
      const phase = options.phase();
      if (phase === 'paused') {
        throw new QuestionnaireError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提交。');
      }
      if (phase !== 'running') {
        throw new QuestionnaireError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      }
      
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new QuestionnaireError(400, 'INVALID_ANSWERS', '作答内容无效。');
      }
      const record = body as Record<string, unknown>;
      if (!Array.isArray(record.answers)) {
        throw new QuestionnaireError(400, 'INVALID_ANSWERS', '作答内容无效。');
      }
      const durationMs = typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) ? record.durationMs : 0;
      // 未绑定名单的学生不能提交（不自动绑定，也不新建绑定入口）。
      const studentId = identity.studentId;
      if (!studentId) {
        throw new QuestionnaireError(403, 'CLASSWORK_UNBOUND', '请先从名单选择学生档案。');
      }
      const result = options.store.submit(
        options.meetingId(),
        request.params.qid,
        { participantId: identity.participantId, studentId, name: identity.name, className: identity.className },
        record.answers,
        durationMs,
        now(),
      );
      return reply.code(201).send(result);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });
}
