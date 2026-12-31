import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { runMeetingHarness } from './meeting-harness-runtime.ts';

async function loopbackModel(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/v1`;
}

test('Harness restores completed user and assistant turns and omits unapproved archive access', { timeout: 10_000 }, async t => {
  const history = [
    { role: 'user', text: '上次提到的主题是什么？' },
    { role: 'assistant', text: '上次的主题是分组讨论。' },
    { role: 'user', text: '先把它记在这段对话里。' },
    { role: 'assistant', text: '好，我记住了。' },
  ] as const;
  const prompt = '再说一次之前的主题。';
  const answer = '之前的主题是分组讨论。';
  const requests: {
    messages: { role: string; content: string | null }[];
    tools?: { function: { name: string } }[];
  }[] = [];
  const baseUrl = await loopbackModel(t, async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const completion = {
        id: 'fixture-history', object: 'chat.completion.chunk', model: 'qwen3.8-flash',
      };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        { ...completion, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] },
        { ...completion, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
    } catch {
      response.writeHead(500).end();
    }
  });
  let archiveReads = 0;
  const result = await runMeetingHarness({
    prompt, history, modelId: 'qwen3.8-flash', baseUrl,
    credential: 'harness-test-credential', signal: t.signal, builtInMeetingQueries: false,
    installedSkills: [{ name: 'meeting-notes', description: '整理笔记', content: '梳理用户提供的笔记。', allowedTools: [] }],
    async executeTool() { assert.fail('The built-in tools are disabled'); },
    async readArchiveEvidence() { archiveReads++; return {}; },
  });

  assert.equal(result, answer);
  assert.equal(requests.length, 1);
  const { messages, tools } = requests[0];
  const previous = messages.filter(message => history.some(({ text }) => text === message.content));
  assert.deepEqual(previous.map(({ role, content }) => ({ role, text: content })), history);
  assert.deepEqual(messages.find(message => message.content === prompt), { role: 'user', content: prompt });
  assert.deepEqual(tools?.map(tool => tool.function.name), ['skill']);
  assert.equal(archiveReads, 0);
});

test('Harness rejects provider redirects', { timeout: 10_000 }, async t => {
  const requests: (string | undefined)[] = [];
  const baseUrl = await loopbackModel(t, (request, response) => {
    requests.push(request.url);
    if (request.url === '/v1/chat/completions') response.writeHead(307, { Location: '/redirect' });
    else response.writeHead(404);
    response.end();
  });
  await assert.rejects(runMeetingHarness({
    prompt: '测试', modelId: 'qwen3.8-flash', baseUrl,
    credential: 'harness-test-credential', signal: t.signal, builtInMeetingQueries: false,
    async executeTool() { assert.fail('The built-in tools are disabled'); },
  }));
  assert.deepEqual(requests, ['/v1/chat/completions']);
});
