import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeCaptionResult } from './native-caption-adapter.ts';
import { createQwenCaptionOpener, QwenCaptionError } from './qwen-caption-adapter.ts';

const key = 'fake-controllable-credential';

class MockSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  sent: Parameters<WebSocket['send']>[0][] = [];

  send(data: Parameters<WebSocket['send']>[0]) {
    assert.equal(this.readyState, WebSocket.OPEN);
    this.sent.push(data);
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }

  connect() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  control(index: number) {
    return JSON.parse(String(this.sent[index]));
  }

  event(event: string, payload: object = {}, header: object = {}) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      header: { task_id: this.control(0).header.task_id, event, attributes: {}, ...header },
      payload,
    }) }));
  }

  sentence(sentence: object) {
    this.event('result-generated', { output: { sentence } });
  }
}

function setup(signal?: AbortSignal) {
  const socket = new MockSocket();
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
  const open = createQwenCaptionOpener((url, options) => {
    assert.equal(url, 'wss://maas.qianwenaiapi.com/api-ws/v1/inference');
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${key}`);
    return socket;
  });
  const opening = open({ apiKey: key }, result => results.push(result), error => errors.push(error), signal);
  socket.connect();
  return { socket, results, errors, opening };
}

test('opens only after task confirmation and sends 16 kHz PCM frames', async () => {
  const { socket, opening } = setup();
  let opened = false;
  void opening.then(() => { opened = true; });
  await new Promise(setImmediate);
  assert.equal(opened, false);
  const run = socket.control(0);
  assert.match(run.header.task_id, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
  assert.equal(run.header.action, 'run-task');
  assert.equal(run.header.streaming, 'duplex');
  assert.deepEqual(run.payload, {
    task_group: 'audio', task: 'asr', function: 'recognition', model: 'qwen-audio-3.1-asr-flash-streaming',
    parameters: { format: 'pcm', sample_rate: 16_000 }, input: {},
  });
  socket.event('task-started');
  const session = await opening;
  const audio = new Uint8Array(3_202);
  audio.set([42, 255], 3_200);
  await session.write(audio);
  assert.deepEqual(socket.sent.slice(1), [new Uint8Array(3_200), Uint8Array.of(42, 255)]);
  session.close();
});

test('emits interim sentences as partial and finalized sentences as final, including the tail received before task completion', async () => {
  const { socket, opening, results, errors } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({ sentence_id: 1, begin_time: 0, end_time: null, text: '撸班', sentence_end: false });
  socket.sentence({ sentence_id: 0, begin_time: 0, end_time: 100, text: '心跳', heartbeat: true, sentence_end: true });
  assert.deepEqual(results, [{ text: '撸班', startMs: 0, endMs: 0, final: false, sentenceId: 1 }]);
  results.length = 0;

  socket.sentence({ sentence_id: 1, begin_time: 120, end_time: 3550, text: '鲁班。', sentence_end: true });
  const finishing = session.finish();
  let finished = false;
  void finishing.then(() => { finished = true; });
  await new Promise(setImmediate);
  assert.equal(finished, false);
  assert.deepEqual(socket.control(1), {
    header: { action: 'finish-task', task_id: socket.control(0).header.task_id, streaming: 'duplex' }, payload: { input: {} },
  });
  socket.sentence({ sentence_id: 2, begin_time: 4540, end_time: 6290, text: '蓝色风筝。', sentence_end: true });
  socket.event('task-finished', { output: {}, usage: { duration: 6, input_tokens: 73 } });
  await finishing;
  assert.deepEqual(results, [
    { text: '鲁班。', startMs: 120, endMs: 3550, final: true, sentenceId: 1 },
    { text: '蓝色风筝。', startMs: 4540, endMs: 6290, final: true, sentenceId: 2 },
  ]);
  assert.deepEqual(errors, []);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('rejects a failed startup without exposing upstream diagnostic text', async () => {
  const { socket, opening, errors } = setup();
  socket.event('task-failed', {}, { error_code: key, error_message: `credential ${key}` });
  await assert.rejects(opening, (error: unknown) =>
    error instanceof QwenCaptionError && error.code === 'recognition' && !error.message.includes(key));
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.deepEqual(errors, []);
});

test('rejects unfinished tail on disconnect', async () => {
  const { socket, opening, errors } = setup();
  socket.event('task-started');
  const session = await opening;
  const finishing = session.finish();
  socket.close();
  await assert.rejects(finishing, { code: 'connection' });
  assert.equal(errors.length, 1);
});

test('does not emit final text when the service omits its timestamp', async () => {
  const { socket, opening, results, errors } = setup();
  socket.event('task-started');
  const session = await opening;
  const finishing = session.finish();
  socket.sentence({ sentence_id: 1, begin_time: 120, end_time: null, text: '没有时间戳。', sentence_end: true });
  await assert.rejects(finishing, { code: 'protocol' });
  assert.deepEqual(results, []);
  assert.equal(errors.length, 1);
});

test('closes a cancelled opening without reporting an unexpected recognition error', async () => {
  const abort = new AbortController();
  const { socket, opening, errors } = setup(abort.signal);
  abort.abort();
  await assert.rejects(opening, { code: 'closed' });
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.deepEqual(errors, []);
});

test('bounds the pending audio queue when the WebSocket stops draining', async () => {
  const { socket, opening, errors } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.bufferedAmount = 1_200_000;
  await assert.rejects(session.write(new Uint8Array(3_200)), { code: 'audio' });
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.equal(errors.length, 1);
});

// 以下用例的报文形状取自真实 wss 抓包（千问 qwen-audio-3.1-asr-flash-streaming）。
test('parses word-level detail and derives the stable prefix from fixed words', async () => {
  const { socket, opening, results } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({
    sentence_id: 7, begin_time: 200, end_time: 3_440, sentence_end: false,
    text: '明天上午10点在黄浦区开复盘会',
    words: [
      { text: '明天', begin_time: 200, end_time: 720, fixed: true, punctuation: '', speaker_id: null },
      { text: '上午', begin_time: 720, end_time: 1_160, fixed: true, punctuation: '', speaker_id: null },
      { text: '10', begin_time: 1_160, end_time: 1_360, fixed: true, punctuation: '', speaker_id: null },
      { text: '点在', begin_time: 1_360, end_time: 1_880, fixed: true, punctuation: '', speaker_id: null },
      { text: '黄浦区', begin_time: 1_880, end_time: 2_680, fixed: true, punctuation: '', speaker_id: null },
      { text: '开复盘会', begin_time: 2_680, end_time: 3_440, fixed: true, punctuation: '', speaker_id: null },
    ],
  });
  const [result] = results;
  assert.equal(result?.sentenceId, 7);
  assert.equal(result?.stablePrefixLen, '明天上午10点在黄浦区开复盘会'.length);
  assert.deepEqual(result?.words?.map(word => word.text), ['明天', '上午', '10', '点在', '黄浦区', '开复盘会']);
  assert.equal(result?.words?.[0]?.fixed, true);
  session.close();
});

test('counts trailing punctuation into the stable prefix so offsets stay aligned', async () => {
  const { socket, opening, results } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({
    sentence_id: 1, begin_time: 0, end_time: 2_000, sentence_end: false,
    text: '明天，上午',
    words: [
      { text: '明天', begin_time: 0, end_time: 500, fixed: true, punctuation: '，', speaker_id: null },
      { text: '上午', begin_time: 500, end_time: 2_000, fixed: false, punctuation: '', speaker_id: null },
    ],
  });
  // 「明天，」含标点 3 字；「上午」未锁定，不计入。
  assert.equal(results[0]?.stablePrefixLen, 3);
  session.close();
});

test('degrades to an undeclared prefix when words cannot rebuild the text verbatim', async () => {
  const { socket, opening, results } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({
    sentence_id: 1, begin_time: 0, end_time: 2_000, sentence_end: false,
    // words 拼起来是「明天上午」，与 text 不一致（差一个「的」），偏移不可信。
    text: '明天上午的会',
    words: [
      { text: '明天', begin_time: 0, end_time: 500, fixed: true, punctuation: '', speaker_id: null },
      { text: '上午', begin_time: 500, end_time: 2_000, fixed: true, punctuation: '', speaker_id: null },
    ],
  });
  assert.equal(results[0]?.stablePrefixLen, 0, '拼不回正文时必须放弃词级偏移，否则会锁死错位的字符');
  session.close();
});

test('keeps text-only results working when the vendor omits word detail', async () => {
  const { socket, opening, results } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({ sentence_id: 3, begin_time: 0, end_time: 1_000, sentence_end: false, text: '没有词信息' });
  assert.equal(results[0]?.words, undefined);
  assert.equal(results[0]?.stablePrefixLen, undefined);
  assert.equal(results[0]?.text, '没有词信息');
  session.close();
});

test('tolerates malformed word entries without breaking recognition', async () => {
  const { socket, opening, results, errors } = setup();
  socket.event('task-started');
  const session = await opening;
  socket.sentence({
    sentence_id: 1, begin_time: 0, end_time: 1_000, sentence_end: false,
    text: '正常文本',
    words: [{ text: 123 }, null],
  });
  // 词级明细是增强项：解析失败只丢弃它，正文照常产出。
  assert.equal(results[0]?.text, '正常文本');
  assert.equal(results[0]?.words, undefined);
  assert.deepEqual(errors, []);
  session.close();
});
