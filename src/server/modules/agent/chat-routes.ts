import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { chatLimits } from '../../../contracts/chat.ts';
import { ChatInputError, isChatId } from './chat-input.ts';
import type { createChatService } from './chat-service.ts';
import { ChatStoreError, type createChatStore } from './chat-store.ts';
import { ChatModelError } from './local-chat-model.ts';

type IdParams = { Params: { id: string } };

function chatId(value: unknown) {
  if (!isChatId(value)) throw new ChatInputError(400, 'INVALID_CHAT_INPUT', '会话或消息编号无效。');
  return value;
}

function respond(reply: FastifyReply, action: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(action());
  } catch (error) {
    if (!(error instanceof ChatInputError || error instanceof ChatStoreError || error instanceof ChatModelError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      retryable: error.statusCode >= 500,
      requestId: reply.request.id,
    });
  }
}

export function registerChatRoutes(
  app: FastifyInstance, store: ReturnType<typeof createChatStore>, service: ReturnType<typeof createChatService>,
) {
  app.get<{ Querystring: { page?: unknown } }>('/api/conversations', (request, reply) => respond(reply, () => {
    const raw = request.query.page;
    if (raw === undefined) return store.list(1);
    const page = typeof raw === 'string' && /^[1-9][0-9]{0,5}$/.test(raw) ? Number(raw) : 0;
    if (!page) throw new ChatInputError(400, 'INVALID_CHAT_INPUT', '页码无效。');
    return store.list(page);
  }));

  app.put<IdParams>('/api/conversations/:id', (request, reply) => respond(reply, () => (
    store.ensureConversation(chatId(request.params.id))
  )));

  app.get<IdParams & { Querystring: { before?: unknown } }>('/api/conversations/:id', (request, reply) => (
    respond(reply, () => store.detail(
      chatId(request.params.id), request.query.before === undefined ? undefined : chatId(request.query.before),
    ))
  ));

  app.post<IdParams>('/api/conversations/:id/messages', { bodyLimit: chatLimits.requestBytes }, (request, reply) => (
    respond(reply, () => {
      const connection = service.open(chatId(request.params.id), request.body);
      reply.raw.once('close', () => {
        try {
          connection.disconnect();
        } catch {
          request.log.error('无法保存已断开的对话。');
        }
      });
      async function* lines() {
        for await (const event of connection.events) yield JSON.stringify(event) + '\n';
      }
      reply.type('application/x-ndjson; charset=utf-8');
      return Readable.from(lines(), { objectMode: false });
    })
  ));

  app.post<IdParams>('/api/requests/:id/cancel', (request, reply) => respond(reply, () => (
    service.cancel(chatId(request.params.id))
  )));
}
