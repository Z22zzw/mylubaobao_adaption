import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import { streamLocalChat, streamQianwenChat, validateLocalChatProvider, type ModelChatMessage } from './local-chat-model.ts';

const sampleMessages: ModelChatMessage[] = [{ role: 'user', content: '合成提问' }];

async function fixture(t: TestContext, handler: RequestListener): Promise<ProviderConfiguration> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    id: 'example', revision: 1, name: '本机模型', modelId: 'local:sample',
    baseUrl: `http://localhost:${address.port}/v1`, protocol: 'openai-compatible',
    credentialRef: null, credentialStatus: 'none', capabilities: ['chat'],
  };
}

async function chunks(provider: ProviderConfiguration, messages = sampleMessages, options?: { requireComplete?: boolean }) {
  const result = [];
  for await (const delta of streamLocalChat(provider, messages, new AbortController().signal, options)) result.push(delta);
  return result;
}

function delta(content: string, ending = '\n\n') {
  return 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + ending;
}

test('posts the chosen model and actual image data, streams fragmented SSE, and omits reasoning', async (t) => {
  const messages: ModelChatMessage[] = [{
    role: 'user', content: [{ type: 'text', text: '合成图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
  }];
  let release!: () => void;
  const mayComplete = new Promise<void>(resolve => { release = resolve; });
  const requestBodies: unknown[] = [];
  const provider = await fixture(t, async (request, response) => {
    const received: Buffer[] = [];
    for await (const chunk of request) received.push(chunk);
    requestBodies.push({ method: request.method, path: request.url, body: JSON.parse(Buffer.concat(received).toString()) });
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(': keepalive\r\n\r\ndata\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"internal text","tool_calls":[]}}]}\r\n\r\n');
    const text = Buffer.from('data: {"choices":\r\ndata: [{"delta":{"content":"你好"}}]}\r\n\r\n');
    const cut = text.indexOf(Buffer.from('你')) + 1;
    response.write(text.subarray(0, cut));
    setImmediate(() => response.write(text.subarray(cut)));
    await mayComplete;
    response.end(delta('！', '\r\r') + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\r');
  });
  provider.capabilities.push('vision');

  const iterator = streamLocalChat(provider, messages, new AbortController().signal)[Symbol.asyncIterator]();
  try {
    assert.deepEqual(await iterator.next(), { done: false, value: '你好' });
    assert.deepEqual(requestBodies, [{
      method: 'POST', path: '/v1/chat/completions', body: { model: provider.modelId, messages, stream: true, max_tokens: 1024 },
    }]);
  } finally {
    release();
  }
  assert.deepEqual(await iterator.next(), { done: false, value: '！' });
  assert.equal((await iterator.next()).done, true);
});

test('redacts an echoed credential even when split between streamed chunks', async (t) => {
  const credentialRef = 'MYLUBAOBAO_MODEL_KEY_TEST_STREAM';
  const secret = 'synthetic-test-key';
  const previous = process.env[credentialRef];
  process.env[credentialRef] = secret;
  t.after(() => {
    if (previous === undefined) delete process.env[credentialRef];
    else process.env[credentialRef] = previous;
  });
  let authorization: string | undefined;
  const provider = await fixture(t, (request, response) => {
    authorization = request.headers.authorization;
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(delta('前缀 synthetic-') + delta('test-key 后缀') + 'data: [DONE]\n\n');
  });
  provider.credentialRef = credentialRef;
  assert.equal((await chunks(provider)).join(''), '前缀 ［凭据已隐藏］ 后缀');
  assert.equal(authorization, 'Bearer ' + secret);
});

test('requires an explicit finish signal and rejects empty and unsupported replies', async (t) => {
  const byPath = new Map([
    ['/truncated/chat/completions', delta('已有部分文字')],
    ['/empty/chat/completions', 'data: [DONE]\n\n'],
    ['/tool/chat/completions', 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'],
    ['/bad/chat/completions', 'data: {"error":{"message":"private upstream detail"}}\n\n'],
    ['/length/chat/completions', delta('有限长度') + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'],
  ]);
  const provider = await fixture(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(byPath.get(request.url ?? ''));
  });
  const at = (path: string) => ({ ...provider, baseUrl: provider.baseUrl.replace(/v1$/, path) });
  for (const [path, code] of [
    ['truncated', 'CHAT_MODEL_TRUNCATED'], ['empty', 'CHAT_MODEL_EMPTY'],
    ['tool', 'CHAT_MODEL_UNSUPPORTED'], ['bad', 'CHAT_MODEL_INVALID_RESPONSE'],
  ]) {
    await assert.rejects(chunks(at(path)), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code: string }).code, code);
      assert.doesNotMatch(error.message, /private upstream detail/);
      return true;
    });
  }
  assert.deepEqual(await chunks(at('length')), ['有限长度']);
});

test('requiring a complete answer rejects an explicit length cutoff and accepts a standard DONE', async (t) => {
  const provider = await fixture(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const limit = request.url?.startsWith('/length/');
    response.end(delta('实际回复') +
      (limit ? 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n' : '') +
      'data: [DONE]\n\n');
  });
  const limited = { ...provider, baseUrl: provider.baseUrl.replace(/v1$/, 'length') };
  const requireComplete = { requireComplete: true };
  assert.deepEqual(await chunks(limited), ['实际回复']);
  await assert.rejects(chunks(limited, sampleMessages, requireComplete), { statusCode: 502, code: 'CHAT_MODEL_OUTPUT_LIMIT' });
  assert.deepEqual(await chunks(provider, sampleMessages, requireComplete), ['实际回复']);
});

test('a strict length cutoff yields the last visible text with credentials redacted before failing', async (t) => {
  const credentialRef = 'MYLUBAOBAO_MODEL_KEY_TEST_CUTOFF';
  const previous = process.env[credentialRef];
  process.env[credentialRef] = 'synthetic-cutoff-key';
  t.after(() => {
    if (previous === undefined) delete process.env[credentialRef];
    else process.env[credentialRef] = previous;
  });
  const provider = await fixture(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(delta('已接收 synthetic-') +
      'data: {"choices":[{"delta":{"content":"cutoff-key 末段"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
  });
  provider.credentialRef = credentialRef;
  const iterator = streamLocalChat(provider, sampleMessages, new AbortController().signal, { requireComplete: true });
  assert.deepEqual(await iterator.next(), { done: false, value: '已接收 ' });
  assert.deepEqual(await iterator.next(), { done: false, value: '［凭据已隐藏］ 末段' });
  await assert.rejects(iterator.next(), { statusCode: 502, code: 'CHAT_MODEL_OUTPUT_LIMIT' });
});

test('cancellation aborts the upstream socket after a partial answer', async (t) => {
  let closed!: () => void;
  const upstreamClosed = new Promise<void>(resolve => { closed = resolve; });
  const provider = await fixture(t, (request, response) => {
    response.once('close', closed);
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(delta('已到达'));
  });
  const controller = new AbortController();
  const iterator = streamLocalChat(provider, sampleMessages, controller.signal)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value, '已到达');
  const next = assert.rejects(iterator.next(), { statusCode: 499, code: 'CHAT_MODEL_CANCELLED' });
  controller.abort();
  await next;
  await upstreamClosed;
});

test('refuses redirects, non-loopback providers, cloud IDs and undeclared capabilities', async (t) => {
  const paths: (string | undefined)[] = [];
  const provider = await fixture(t, (request, response) => {
    paths.push(request.url);
    request.resume();
    response.writeHead(302, { location: '/other' });
    response.end();
  });
  assert.throws(() => validateLocalChatProvider({ ...provider, baseUrl: 'https://example.invalid/v1' }), { code: 'CHAT_MODEL_LOCAL_ONLY' });
  assert.throws(() => validateLocalChatProvider({ ...provider, modelId: 'example:8b-cloud' }), { code: 'CHAT_MODEL_CLOUD_ID' });
  assert.throws(() => validateLocalChatProvider({ ...provider, capabilities: [] }), { code: 'CHAT_MODEL_CHAT_REQUIRED' });
  assert.throws(() => validateLocalChatProvider({ ...provider, credentialRef: 'MYLUBAOBAO_MODEL_KEY_MISSING_STREAM' }), { code: 'CHAT_MODEL_CREDENTIAL' });
  await assert.rejects(chunks(provider, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]), {
    code: 'CHAT_MODEL_VISION_REQUIRED',
  });
  await assert.rejects(chunks(provider), { code: 'CHAT_MODEL_REDIRECT' });
  assert.deepEqual(paths, ['/v1/chat/completions']);
});

test('bounds an incomplete event before parsing', async (t) => {
  const provider = await fixture(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: ');
    response.end('a'.repeat(1024 * 1024));
  });
  await assert.rejects(chunks(provider), { code: 'CHAT_MODEL_TOO_LARGE' });
});

test('Qianwen credentials go only to the official TLS endpoint and the model receives only text', async (t) => {
  const provider: ProviderConfiguration = {
    id: 'qianwen-example', revision: 1, name: '千问', modelId: 'qwen3.8-flash',
    baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1', protocol: 'openai-compatible',
    credentialRef: 'MYLUBAOBAO_MODEL_KEY_QIANWEN', credentialStatus: 'available', capabilities: ['chat'],
  };
  const credential = 'synthetic-test-key';
  let status = 200;
  let jsonError: string | null = null;
  const request = t.mock.method(https, 'request', (...[url, options, reply]: unknown[]) => {
    assert.equal(String(url), provider.baseUrl + '/chat/completions');
    const requestOptions = options as https.RequestOptions;
    assert.equal(requestOptions.rejectUnauthorized, true);
    assert.equal(requestOptions.method, 'POST');
    assert.deepEqual(requestOptions.headers && 'Authorization' in requestOptions.headers && requestOptions.headers.Authorization,
      'Bearer ' + credential);

    const connection = new PassThrough();
    connection.once('data', body => {
      assert.deepEqual(JSON.parse(body.toString()), {
        model: provider.modelId, messages: sampleMessages, stream: true, max_tokens: 1024, enable_thinking: false,
      });
      const response = Object.assign(new PassThrough(), {
        statusCode: status,
        headers: jsonError === null
          ? { 'content-type': 'text/event-stream', location: 'https://example.invalid/' }
          : { 'content-type': 'application/json' },
      });
      (reply as (response: PassThrough) => void)(response);
      response.end(jsonError ?? (delta('前缀 synthetic-') + delta('test-key 后缀') + 'data: [DONE]\n\n'));
    });
    return connection;
  });
  syncBuiltinESMExports();
  t.after(() => {
    request.mock.restore();
    syncBuiltinESMExports();
  });

  async function reply(configuration = provider, messages = sampleMessages, secret: string | undefined = credential) {
    const result: string[] = [];
    for await (const chunk of streamQianwenChat(configuration, messages, new AbortController().signal, { credential: secret })) {
      result.push(chunk);
    }
    return result.join('');
  }

  for (const baseUrl of ['https://example.invalid/v1', provider.baseUrl + '/other', provider.baseUrl + '?x=1',
    provider.baseUrl.replace('https:', 'http:'), provider.baseUrl.replace('.com/', '.com:444/')]) {
    await assert.rejects(reply({ ...provider, baseUrl }), { code: 'CHAT_MODEL_CONFIGURATION' });
  }
  await assert.rejects(reply({ ...provider, credentialRef: null }), { code: 'CHAT_MODEL_CONFIGURATION' });
  await assert.rejects(reply(provider, sampleMessages, ''), { code: 'CHAT_MODEL_CREDENTIAL' });
  await assert.rejects(reply(provider, [{ role: 'user', content: [{ type: 'text', text: '附件文字' }] }]),
    { code: 'CHAT_MODEL_QIANWEN_TEXT_ONLY' });
  assert.equal(request.mock.callCount(), 0);

  assert.equal(await reply(), '前缀 ［凭据已隐藏］ 后缀');
  for (const [code, expected] of [[302, 'CHAT_MODEL_REDIRECT'], [401, 'CHAT_MODEL_AUTH'],
    [403, 'CHAT_MODEL_AUTH'], [429, 'CHAT_MODEL_RATE_LIMIT'], [503, 'CHAT_MODEL_UNAVAILABLE']] as const) {
    status = code;
    await assert.rejects(reply(), { code: expected });
  }
  assert.equal(request.mock.callCount(), 6);

  // 上游 400/401 的 JSON 错误体要翻译成可操作的原因，不能笼统说「服务暂时无法回复」。
  status = 400;
  jsonError = JSON.stringify({ error: { code: 'Arrearage', type: 'Arrearage', message: 'Access denied, please make sure your account is in good standing. See overdue-payment.' } });
  await assert.rejects(reply(), { code: 'CHAT_MODEL_ARREARAGE', message: /欠费/ });
  status = 401;
  jsonError = JSON.stringify({ error: { code: 'invalid_api_key', message: 'Invalid API-key provided.' } });
  await assert.rejects(reply(), { code: 'CHAT_MODEL_AUTH', message: /Key 无效/ });
  status = 400;
  jsonError = JSON.stringify({ error: { code: 'some_other_error', message: 'unsupported parameter' } });
  await assert.rejects(reply(), { code: 'CHAT_MODEL_UNAVAILABLE' });
  assert.equal(request.mock.callCount(), 9);
});
