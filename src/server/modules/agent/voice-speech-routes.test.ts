import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerAgentVoiceSpeechRoutes } from './voice-speech-routes.ts';

const root = '/api/agent/voice/sessions/';
const speechPath = (id: string) => root + id + '/speech';
const output = Buffer.from('524946462600000057415645666d742010000000010001002256000044ac00000200100064617461020000000100', 'hex');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

test('agent voice speech serves only bounded text as a non-cacheable WAV', async t => {
  const app = Fastify();
  t.after(() => app.close());
  const session = new AbortController();
  const id = randomUUID();
  const calls: string[] = [];
  registerAgentVoiceSpeechRoutes(app, requested => {
    assert.equal(requested, id);
    return session.signal;
  }, async (text, signal) => {
    assert.equal(signal.aborted, false);
    calls.push(text);
    return output;
  });

  for (const payload of [{ text: '   ' }, { text: '𠀀'.repeat(257) }, { text: '合成文本', voice: 'Other' }, []]) {
    const response = await app.inject({ method: 'POST', url: speechPath(id), payload });
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.json().code, 'AGENT_VOICE_SPEECH_INPUT');
  }
  assert.deepEqual(calls, []);
  const text = '𠀀'.repeat(256);
  const response = await app.inject({ method: 'POST', url: speechPath(id), payload: { text: ' ' + text + ' ' } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['content-type'], 'audio/wav');
  assert.deepEqual(response.rawPayload, output);
  assert.deepEqual(calls, [text]);
});

test('an aborted voice session cannot return late WAV bytes or block its replacement', { timeout: 3_000 }, async t => {
  const app = Fastify();
  t.after(() => app.close());
  const old = new AbortController();
  const fresh = new AbortController();
  const oldId = randomUUID();
  const freshId = randomUUID();
  const started = deferred<AbortSignal>();
  const late = deferred<Buffer>();
  t.after(() => late.resolve(output));
  registerAgentVoiceSpeechRoutes(app, id => id === oldId ? old.signal : fresh.signal, async (text, signal) => {
    if (text === '旧音频') {
      started.resolve(signal);
      return late.promise;
    }
    return output;
  });
  const pending = app.inject({ method: 'POST', url: speechPath(oldId), payload: { text: '旧音频' } });
  const observed = await started.promise;
  const overlap = await app.inject({ method: 'POST', url: speechPath(oldId), payload: { text: '重叠音频' } });
  assert.equal(overlap.statusCode, 409);
  assert.equal(overlap.json().code, 'AGENT_VOICE_SPEECH_BUSY');

  old.abort();
  assert.equal(observed.aborted, true);
  const next = await app.inject({ method: 'POST', url: speechPath(freshId), payload: { text: '新音频' } });
  assert.equal(next.statusCode, 200);
  assert.deepEqual(next.rawPayload, output);
  late.resolve(output);
  const stale = await pending;
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'AGENT_VOICE_SESSION');
  assert.equal(stale.headers['cache-control'], 'no-store');
});

test('a disconnected speech request aborts synthesis without aborting its session', { timeout: 3_000 }, async t => {
  const app = Fastify();
  t.after(() => app.close());
  const session = new AbortController();
  const id = randomUUID();
  const started = deferred<AbortSignal>();
  const disconnected = deferred<void>();
  registerAgentVoiceSpeechRoutes(app, () => session.signal, async (text, signal) => {
    if (text === '断开测试') {
      started.resolve(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          disconnected.resolve();
          reject(signal.reason);
        }, { once: true });
      });
    }
    return output;
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new AbortController();
  const response = fetch(base + speechPath(id), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '断开测试' }),
    signal: client.signal,
  }).catch(error => error);
  const signal = await started.promise;
  client.abort();
  await disconnected.promise;
  assert.equal(signal.aborted, true);
  assert.equal(session.signal.aborted, false);
  assert.equal((await response).name, 'AbortError');
  const retry = await app.inject({ method: 'POST', url: speechPath(id), payload: { text: '下一句' } });
  assert.equal(retry.statusCode, 200);
});
