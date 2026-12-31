import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captionLimits } from '../../../contracts/captions.ts';
import { recordingLimits } from '../../../contracts/recording.ts';
import type { NativeCaptionResult } from './native-caption-adapter.ts';
import { createRealtimeCaptionOpener } from './realtime-caption-adapter.ts';

class FakeSocket extends EventTarget {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed = false;
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close() { this.closed = true; this.readyState = 3; }
  emit(type: string, data?: unknown) {
    if (type === 'open') { this.readyState = 1; this.dispatchEvent(new Event('open')); return; }
    if (type === 'close') { this.readyState = 3; this.dispatchEvent(new Event('close')); return; }
    if (type === 'error') { this.dispatchEvent(new Event('error')); return; }
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}

const frameMs = captionLimits.frameMs;
const frameBytes = Math.round(captionLimits.sampleRate * recordingLimits.bytesPerSample * frameMs / 1_000);
const silent = Buffer.alloc(frameBytes);
function voiced(amplitude = 4_000) {
  const buffer = Buffer.alloc(frameBytes);
  for (let i = 0; i < frameBytes / 2; i += 1) buffer.writeInt16LE(Math.round(Math.sin(i / 4) * amplitude), i * 2);
  return buffer;
}

function setup() {
  const sockets: FakeSocket[] = [];
  const connect = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
  const opener = createRealtimeCaptionOpener(connect as never);
  return { sockets, opener };
}

test('会话配置、实时增量合并 text+stash、停顿自动 commit 并定稿', async () => {
  const { sockets, opener } = setup();
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
    const pending = opener({ apiKey: 'sk-sp-test', vocabulary: { 鲁宝宝: 50, 分数: 5 } }, result => results.push(result), error => errors.push(error), undefined);
  await Promise.resolve();
  const socket = sockets[0]!;
  socket.emit('open');
  const update = socket.sent.find(message => message.type === 'session.update') as
    { session: { input_audio_transcription: { model: string; corpus?: { vocabulary: Record<string, number> } }; turn_detection: null; modalities: string[] } };
  assert.equal(update.session.input_audio_transcription.model, 'fun-asr');
  assert.deepEqual(update.session.input_audio_transcription.corpus?.vocabulary, { 鲁宝宝: 50, 分数: 5 });
  assert.equal(update.session.turn_detection, null);
  assert.deepEqual(update.session.modalities, ['text']);
  socket.emit('message', { type: 'session.updated', session: {} });
  const session = await pending;

  for (let i = 0; i < 3; i += 1) await session.write(voiced());
  socket.emit('message', {
    type: 'conversation.item.input_audio_transcription.delta', item_id: 'item-1', text: '同学们', stash: '好',
  });
  const partial = results.at(-1)!;
  assert.equal(partial.final, false);
  assert.equal(partial.text, '同学们好');
  assert.ok(partial.startMs <= 50 && partial.endMs >= 200);

  socket.emit('message', {
    type: 'conversation.item.input_audio_transcription.delta', item_id: 'item-1', text: '，', stash: '今天学习',
  });
  assert.equal(results.at(-1)!.text, '同学们，今天学习');

  for (let i = 0; i < 5; i += 1) await session.write(silent);
  const commits = socket.sent.filter(message => message.type === 'input_audio_buffer.commit');
  assert.equal(commits.length, 1, '静音超过阈值后应提交一次');

  socket.emit('message', {
    type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: '同学们好，今天学习。',
  });
  const final = results.at(-1)!;
  assert.equal(final.final, true);
  assert.equal(final.text, '同学们好，今天学习。');
  assert.equal(final.startMs, 0);
  assert.ok(final.endMs >= 250 && final.endMs <= 400, '定稿结束时间应为最后一段有效语音的结束点');
  session.close();
});

test('连续讲话超过 12 秒强制 commit，不把整节课攒成一句', async () => {
  const { sockets, opener } = setup();
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
    const pending = opener({ apiKey: 'sk-sp-test' }, result => results.push(result), error => errors.push(error), undefined);
  await Promise.resolve();
  sockets[0]!.emit('open');
  sockets[0]!.emit('message', { type: 'session.updated', session: {} });
  const session = await pending;
  const frames = Math.ceil(12_500 / frameMs);
  for (let i = 0; i < frames; i += 1) await session.write(voiced());
  const commits = sockets[0]!.sent.filter(message => message.type === 'input_audio_buffer.commit');
  assert.equal(commits.length, 1, '长段讲话应在 12 秒处强制提交');
  session.close();
});

test('finish 会提交未定稿的一段并等待 completed', async () => {
  const { sockets, opener } = setup();
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
    const pending = opener({ apiKey: 'sk-sp-test' }, result => results.push(result), error => errors.push(error), undefined);
  await Promise.resolve();
  sockets[0]!.emit('open');
  sockets[0]!.emit('message', { type: 'session.updated', session: {} });
  const session = await pending;
  await session.write(voiced());
  const finishing = session.finish();
  await Promise.resolve();
  assert.equal(sockets[0]!.sent.filter(message => message.type === 'input_audio_buffer.commit').length, 1);
  sockets[0]!.emit('message', {
    type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: '最后一句',
  });
  await finishing;
  assert.equal(results.at(-1)?.text, '最后一句');
  assert.equal(results.at(-1)?.final, true);
});

test('未收到 session.updated 前写入的音频排队，连接报错时上报错误', async () => {
  const { sockets, opener } = setup();
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
    const pending = opener({ apiKey: 'sk-sp-test' }, result => results.push(result), error => errors.push(error), undefined);
  await Promise.resolve();
  sockets[0]!.emit('open');
  sockets[0]!.emit('message', { type: 'session.updated', session: {} });
  const session = await pending;
  await session.write(voiced());
  assert.equal(sockets[0]!.sent.filter(message => message.type === 'input_audio_buffer.append').length, 1);
  sockets[0]!.emit('message', { type: 'error', error: { message: 'model unavailable' } });
  assert.match(errors[0]?.message ?? '', /model unavailable/);
});
