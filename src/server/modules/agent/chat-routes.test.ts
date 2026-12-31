import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { ChatStreamEvent } from '../../../contracts/chat.ts';
import { createProviderStore } from '../settings/provider-store.ts';
import { registerChatRoutes } from './chat-routes.ts';
import { createChatService } from './chat-service.ts';
import { createChatStore } from './chat-store.ts';
import { streamLocalChat } from './local-chat-model.ts';

const json = (method: string, payload: unknown) => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
});

function createChatFixture() {
  const app = Fastify();
  const db = new DatabaseSync(':memory:');
  const providers = createProviderStore(db);
  const chats = createChatStore(db);
  const chat = createChatService(chats, providers, streamLocalChat);
  registerChatRoutes(app, chats, chat);
  app.addHook('preClose', async () => chat.shutdown());
  app.addHook('onClose', async () => db.close());
  return { app, providers };
}

test('chat streams validated attachment content, cancels upstream, and replays a terminal request without inference', async (t) => {
  const payloads: { messages: unknown[] }[] = [];
  let closeUpstream!: () => void;
  const upstreamClosed = new Promise<void>(resolve => { closeUpstream = resolve; });
  const model = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    payloads.push(JSON.parse(Buffer.concat(body).toString()));
    res.once('close', closeUpstream);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const { app, providers } = createChatFixture();
  t.after(async () => {
    model.closeAllConnections();
    await app.close();
    await new Promise<void>(resolve => model.close(() => resolve()));
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const providerId = randomUUID();
  providers.save(providerId, {
    expectedRevision: null, configuration: {
      name: '本机样例', protocol: 'openai-compatible', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      modelId: 'fixture', credentialRef: null, capabilities: ['chat'],
    },
  });
  const conversationId = randomUUID();
  const base = origin + '/api/conversations/' + conversationId;
  assert.equal((await fetch(base, { method: 'PUT' })).status, 200);
  const requestId = randomUUID();
  const input = {
    requestId, providerId, providerRevision: 1, prompt: '核对文件', attachments: [
      { name: '样例.txt', mime: 'text/plain', data: Buffer.from('实际附件内容 0815').toString('base64') },
    ],
  };
  const timeout = AbortSignal.timeout(8_000);
  const stale = await fetch(base + '/messages', { ...json('POST', { ...input, providerRevision: 2 }), signal: timeout });
  assert.equal(stale.status, 409);
  assert.equal(payloads.length, 0);
  const stream = await fetch(base + '/messages', { ...json('POST', input), signal: timeout });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /^application\/x-ndjson/);
  assert.ok(stream.body);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('"type":"delta"')) {
    const next = await reader.read();
    assert.ok(!next.done, received);
    received += decoder.decode(next.value, { stream: true });
  }
  assert.equal(payloads.length, 1);
  assert.match(JSON.stringify(payloads[0].messages), /样例\.txt.*实际附件内容 0815/);

  const cancelled = await fetch(origin + '/api/requests/' + requestId + '/cancel', { method: 'POST', signal: timeout });
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'cancelled');
  await upstreamClosed;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    received += decoder.decode(next.value, { stream: true });
  }
  const events: ChatStreamEvent[] = received.trimEnd().split('\n').map(line => JSON.parse(line));
  const final = events.at(-1);
  assert.ok(final?.type === 'final');
  assert.equal(final.turn.output, '第一段');
  assert.equal(final.turn.status, 'cancelled');
  const detail = await (await fetch(base, { signal: timeout })).json();
  assert.equal(detail.turns[0].attachments[0].name, '样例.txt');
  const replay = await fetch(base + '/messages', { ...json('POST', input), signal: timeout });
  assert.equal(replay.status, 200);
  assert.match(await replay.text(), /"status":"cancelled"/);
  assert.equal(payloads.length, 1);
});

test('an output cutoff preserves its last fragment and stays out of later model context', async (t) => {
  const prompts: unknown[][] = [];
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    prompts.push(JSON.parse(Buffer.concat(chunks).toString()).messages);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (content: string, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + '\n\n';
    response.end(prompts.length === 1 ? frame('第一段', null) + frame('截断前末段', 'length') : frame('下一轮完整回复', 'stop'));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const { app, providers } = createChatFixture();
  t.after(async () => {
    model.closeAllConnections();
    await app.close();
    await new Promise<void>(resolve => model.close(() => resolve()));
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const providerId = randomUUID();
  providers.save(providerId, {
    expectedRevision: null, configuration: { name: '输出上限样例', protocol: 'openai-compatible', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      modelId: 'fixture', credentialRef: null, capabilities: ['chat'] },
  });
  const base = `${origin}/api/conversations/${randomUUID()}`;
  assert.equal((await fetch(base, { method: 'PUT' })).status, 200);
  async function send(prompt: string) {
    const response = await fetch(base + '/messages', json('POST', {
      requestId: randomUUID(), providerId, providerRevision: 1, prompt, attachments: [],
    }));
    assert.equal(response.status, 200);
    return (await response.text()).trim().split('\n').map((line): ChatStreamEvent => JSON.parse(line));
  }

  const events = await send('本轮将截断');
  assert.deepEqual(events.filter(event => event.type === 'delta').map(event => event.text), ['第一段', '截断前末段']);
  const final = events.at(-1);
  assert.ok(final?.type === 'final');
  assert.equal(final.turn.status, 'failed');
  assert.equal(final.turn.output, '第一段截断前末段');
  assert.match(final.turn.error ?? '', /回复达到输出上限/);
  const detail = await (await fetch(base)).json();
  assert.deepEqual(detail.turns, [final.turn]);

  const next = (await send('下一轮提问')).at(-1);
  assert.ok(next?.type === 'final');
  assert.equal(next.turn.status, 'completed');
  assert.deepEqual(prompts[1], [{ role: 'user', content: '下一轮提问' }]);
});
