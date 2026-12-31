import type { FastifyInstance, FastifyReply } from 'fastify';
import { SkillError, type createSkillRunner } from './skill-runner.ts';

function respond(reply: FastifyReply, action: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(action());
  } catch (error) {
    if (!(error instanceof SkillError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code, message: error.message, retryable: error.statusCode >= 500, requestId: reply.request.id,
    });
  }
}

export function registerSkillRoutes(app: FastifyInstance, runner: ReturnType<typeof createSkillRunner>,
  canRun = () => true) {
  app.get('/api/skills', (_request, reply) => respond(reply, () => ({ skills: runner.skills() })));
  app.get<{ Querystring: { conversationId?: unknown; page?: unknown } }>('/api/skill-runs', (request, reply) => respond(reply, () => {
    const { conversationId, page } = request.query;
    const number = page === undefined ? 1 : typeof page === 'string' && /^[1-9][0-9]{0,5}$/.test(page) ? Number(page) : 0;
    return runner.list(conversationId, number);
  }));
  app.post('/api/skill-runs', (request, reply) => respond(reply, () => {
    if (!canRun()) throw new SkillError(409, 'SKILL_DISABLED', '会议查询已关闭。');
    return runner.run(request.body);
  }));
}
