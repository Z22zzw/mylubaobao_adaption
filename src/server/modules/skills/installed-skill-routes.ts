import type { FastifyInstance, FastifyReply } from 'fastify';
import { installedSkillContentBytes } from '../../../contracts/installed-skills.ts';
import { InstalledSkillError, type createInstalledSkillStore } from './installed-skill-store.ts';

export function registerInstalledSkillRoutes(app: FastifyInstance, store: ReturnType<typeof createInstalledSkillStore>) {
  const path = '/api/skills/installed';

  function respond(reply: FastifyReply, action: () => unknown) {
    reply.header('Cache-Control', 'no-store');
    try {
      return reply.send(action());
    } catch (error) {
      if (!(error instanceof InstalledSkillError)) throw error;
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
  }

  function readState(body: unknown, allowArchiveOption = false) {
    if (!body || typeof body !== 'object' || !('enabled' in body) || typeof body.enabled !== 'boolean' ||
        Object.keys(body).some(key => key !== 'enabled' && !(allowArchiveOption && key === 'allowArchiveCloud')) ||
        ('allowArchiveCloud' in body && typeof body.allowArchiveCloud !== 'boolean')) {
      throw new InstalledSkillError(400, 'INVALID_SKILL_STATE', '请选择开启或关闭技能。');
    }
    return { enabled: body.enabled, allowArchiveCloud: 'allowArchiveCloud' in body && body.allowArchiveCloud === true };
  }

  app.get(path, (_request, reply) => respond(reply, () => ({
    skills: store.list(), meetingQueryEnabled: store.meetingQueryEnabled(),
  })));
  app.patch('/api/skills/meeting-query', (request, reply) => respond(reply, () => ({
    meetingQueryEnabled: store.setMeetingQueryEnabled(readState(request.body).enabled),
  })));
  app.patch<{ Params: { id: string } }>(path + '/:id', (request, reply) => respond(reply, () => {
    const { enabled, allowArchiveCloud } = readState(request.body, true);
    return { skill: store.setEnabled(request.params.id, enabled, allowArchiveCloud) };
  }));
  app.post(path, { bodyLimit: installedSkillContentBytes * 6 + 512 }, (request, reply) => respond(reply, () => {
    const { body } = request;
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('content' in body)) {
      throw new InstalledSkillError(400, 'INVALID_SKILL_FILE', '请选择要安装的 SKILL.md。');
    }
    const skill = store.install(body.content);
    reply.code(201);
    return { skill };
  }));
  app.delete<{ Params: { id: string } }>(path + '/:id', (request, reply) => respond(reply, () => {
    store.remove(request.params.id);
    return { removed: true };
  }));
}
