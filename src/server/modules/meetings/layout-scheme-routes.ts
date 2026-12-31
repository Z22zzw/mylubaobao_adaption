import { type FastifyInstance, type FastifyReply } from 'fastify';
import { LayoutSchemeError, type createLayoutSchemeStore } from './layout-scheme-store.ts';

type Store = ReturnType<typeof createLayoutSchemeStore>;
type SchemeParams = { Params: { id: string } };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (error instanceof LayoutSchemeError) {
      return reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        requestId: reply.request.id,
      });
    }
    throw error;
  }
}

/** 布局方案库：仅管理员会话可读写，讲台/教务账号由全局角色闸门拒绝。 */
export function registerLayoutSchemeRoutes(app: FastifyInstance, store: Store) {
  app.get('/api/layout-schemes', (_request, reply) => respond(reply, () => ({ schemes: store.list() })));

  app.post('/api/layout-schemes', { bodyLimit: 256 * 1024 }, (request, reply) => respond(reply, () => {
    const body = request.body;
    if (!record(body)) throw new LayoutSchemeError(400, 'INVALID_REQUEST', '方案名称与布局数据必填。');
    reply.code(201);
    return { scheme: store.create(body.name, body.layout) };
  }));

  app.delete<SchemeParams>('/api/layout-schemes/:id', (request, reply) => respond(reply, () => {
    if (!validId(request.params.id)) throw new LayoutSchemeError(400, 'INVALID_REQUEST', '方案 ID 格式无效。');
    store.remove(request.params.id);
    return { ok: true };
  }));
}
