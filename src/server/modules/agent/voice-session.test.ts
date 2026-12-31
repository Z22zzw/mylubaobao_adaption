import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { NativeCaptionResult, NativeCaptionSession } from '../../adapters/asr/native-caption-adapter.ts';
import { registerAgentVoiceRoutes } from './voice-routes.ts';
import { AgentVoiceError, createAgentVoiceSession } from './voice-session.ts';

const frame = Buffer.alloc(3_200, 1);
const utterance = (text: string, startMs: number, endMs: number, final = true): NativeCaptionResult => ({ text, startMs, endMs, final });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function fixture(idleMs?: number) {
  const openings: Array<{
    emit: (result: NativeCaptionResult) => void;
    fail: (error: Error) => void;
    signal?: AbortSignal;
  }> = [];
  const writes: Buffer[] = [];
  let closes = 0;
  let pending: Promise<NativeCaptionSession> | undefined;
  let writeBarrier: Promise<void> | undefined;
  let deny = false;
  const native: NativeCaptionSession = {
    async write(bytes) {
      writes.push(Buffer.from(bytes));
      const barrier = writeBarrier;
      writeBarrier = undefined;
      await barrier;
    },
    async finish() { throw new Error('Ending the voice trial must not publish a new utterance.'); },
    close() { closes++; },
  };
  const service = createAgentVoiceSession({
    idleMs,
    assertCanStart() {
      if (deny) throw new AgentVoiceError(409, 'AUDIO_BUSY', '本机正在采音。');
    },
    async openNative(emit, fail, signal) {
      openings.push({ emit, fail, signal });
      const deferredOpen = pending;
      pending = undefined;
      return deferredOpen ?? native;
    },
  });
  return {
    service, openings, writes, native, closes: () => closes,
    hold(open: Promise<NativeCaptionSession>) { pending = open; },
    holdWrite(write: Promise<void>) { writeBarrier = write; },
    deny() { deny = true; },
  };
}

test('serializes frames and only publishes distinct forward-moving native finals', async () => {
  const f = fixture();
  const id = randomUUID();
  try {
    const starting = f.service.start(id);
    const duplicate = f.service.start(id);
    assert.equal(f.service.active(), true);
    assert.deepEqual(await starting, { sessionId: id, partial: null, finals: [] });
    assert.deepEqual(await duplicate, { sessionId: id, partial: null, finals: [] });
    assert.equal(f.openings.length, 1);
    await assert.rejects(f.service.start(randomUUID()), { code: 'AGENT_VOICE_BUSY' });
    const emit = f.openings[0].emit;

    const zero = f.service.write(id, 0, frame);
    const replay = f.service.write(id, 0, frame);
    emit(utterance('临时语句', 0, 70, false));
    assert.equal((await zero).partial, '临时语句');
    assert.equal((await replay).partial, '临时语句');
    assert.equal(f.writes.length, 1);
    await assert.rejects(f.service.write(id, 0, Buffer.alloc(3_200)), { code: 'AGENT_VOICE_FRAME_CONFLICT' });
    await assert.rejects(f.service.write(id, 2, frame), { code: 'AGENT_VOICE_SEQUENCE' });

    emit(utterance('第一句', 0, 100));
    emit(utterance('重复定稿', 0, 100));
    emit(utterance('迟到临时稿', 0, 90, false));
    emit(utterance('第二句', 0, 180));
    const next = await f.service.write(id, 1, frame);
    assert.deepEqual(next, {
      sessionId: id, partial: null, finals: [{ sequence: 1, text: '第一句' }, { sequence: 2, text: '第二句' }],
    });
    for (let index = 0; index < 100; index++) emit(utterance('长'.repeat(255) + '😀尾', 0, 200 + index));
    const bounded = await f.service.write(id, 2, frame);
    assert.ok(bounded.finals.length < 100);
    assert.equal(bounded.finals.at(-1)?.sequence, 102);
    assert.equal(bounded.finals.at(-1)?.text, '长'.repeat(255) + '😀尾');
    emit(utterance('长'.repeat(12_001), 0, 301));
    await assert.rejects(f.service.write(id, 3, frame), { code: 'AGENT_VOICE_TEXT_TOO_LONG' });
    assert.equal(f.service.active(), false);
  } finally { f.service.shutdown(); }
});

test('stop cancels a starting request, rejects its replay, and closes any late native resource', async () => {
  const f = fixture();
  const id = randomUUID();
  const delayed = deferred<NativeCaptionSession>();
  try {
    f.hold(delayed.promise);
    const started = assert.rejects(f.service.start(id), { code: 'AGENT_VOICE_SESSION' });
    await Promise.resolve();
    const old = f.openings[0];
    f.service.stop(id);
    assert.equal(old.signal?.aborted, true);
    await started;
    assert.equal(f.service.active(), false);
    await assert.rejects(f.service.start(id), { code: 'AGENT_VOICE_SESSION' });

    const replacement = randomUUID();
    await f.service.start(replacement);
    const signal = f.service.signal(replacement);
    delayed.resolve(f.native);
    await delay(0);
    assert.equal(f.closes(), 1);
    old.emit(utterance('旧会话迟到文字', 0, 100));
    assert.deepEqual((await f.service.write(replacement, 0, frame)).finals, []);
    f.service.stop(replacement);
    assert.equal(signal.aborted, true);
  } finally {
    delayed.resolve(f.native);
    f.service.shutdown();
  }
});

test('an idle or failed native session releases its window and invalidates model or TTS work', async () => {
  const f = fixture(40);
  try {
    const id = randomUUID();
    await f.service.start(id);
    const signal = f.service.signal(id);
    await delay(65);
    assert.equal(signal.aborted, true);
    assert.equal(f.service.active(), false);
    const second = randomUUID();
    await f.service.start(second);
    const secondSignal = f.service.signal(second);
    f.openings[1].fail(new Error('private native details'));
    assert.equal(secondSignal.aborted, true);
    assert.equal(f.service.active(), false);
    assert.doesNotMatch(secondSignal.reason.message, /private/);
    f.deny();
    await assert.rejects(f.service.start(randomUUID()), { code: 'AUDIO_BUSY' });
  } finally { f.service.shutdown(); }
});

test('voice HTTP routes enforce their scoped parser, exact PCM and reordered stop', async () => {
  const f = fixture();
  const app = Fastify();
  registerAgentVoiceRoutes(app, f.service);
  const base = '/api/agent/voice/sessions';
  try {
    await app.ready();
    assert.equal(app.hasContentTypeParser('application/octet-stream'), false);
    const stopped = randomUUID();
    const erased = await app.inject({ method: 'DELETE', url: base + '/' + stopped });
    assert.equal(erased.statusCode, 204);
    assert.equal(erased.headers['cache-control'], 'no-store');
    const late = await app.inject({ method: 'POST', url: base, payload: { id: stopped } });
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().code, 'AGENT_VOICE_SESSION');
    const malformed = await app.inject({ method: 'POST', url: base, payload: { id: 'invalid' } });
    assert.equal(malformed.statusCode, 400);

    const id = randomUUID();
    const started = await app.inject({ method: 'POST', url: base, payload: { id } });
    assert.equal(started.statusCode, 200, started.body);
    const send = (sequence: string, payload: Buffer) => app.inject({
      method: 'PUT', url: base + '/' + id + '/frames/' + sequence, payload,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.equal((await send('0', Buffer.alloc(3_199))).statusCode, 400);
    assert.equal((await send('0', Buffer.alloc(3_201))).statusCode, 413);
    assert.equal((await send('-1', frame)).statusCode, 400);
    assert.equal((await send('0', frame)).statusCode, 200);
    assert.equal((await app.inject({ method: 'DELETE', url: base + '/' + id })).statusCode, 204);
    assert.equal((await send('1', frame)).statusCode, 409);
  } finally { f.service.shutdown(); await app.close(); }
});

test('native startup errors release ownership without exposing private details', async () => {
  let attempts = 0;
  const f = fixture();
  const service = createAgentVoiceSession({
    async openNative() {
      if (++attempts === 1) throw new Error('private startup data');
      return f.native;
    },
  });
  try {
    const failed = randomUUID();
    await assert.rejects(service.start(failed), error => {
      assert.ok(error instanceof AgentVoiceError);
      assert.equal(error.code, 'AGENT_VOICE_ASR_UNAVAILABLE');
      assert.equal(error.statusCode, 503);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(service.active(), false);
    await assert.rejects(service.start(failed), { code: 'AGENT_VOICE_SESSION' });
    assert.equal((await service.start(randomUUID())).finals.length, 0);
  } finally { service.shutdown(); f.service.shutdown(); }
});

test('stopping an in-flight frame rejects the request and its identical retry promptly', async () => {
  const f = fixture();
  const id = randomUUID();
  const pending = deferred<void>();
  try {
    await f.service.start(id);
    f.holdWrite(pending.promise);
    const a = assert.rejects(f.service.write(id, 0, frame), { code: 'AGENT_VOICE_SESSION' });
    const b = assert.rejects(f.service.write(id, 0, frame), { code: 'AGENT_VOICE_SESSION' });
    await Promise.resolve();
    assert.equal(f.writes.length, 1);
    f.service.stop(id);
    await Promise.all([a, b]);
    const next = randomUUID();
    await f.service.start(next);
    pending.resolve();
    assert.deepEqual((await f.service.write(next, 0, frame)).finals, []);
  } finally { pending.resolve(); f.service.shutdown(); }
});
