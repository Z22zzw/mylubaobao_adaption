import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { captionLimits } from '../../../contracts/captions.ts';
import { recordingLimits } from '../../../contracts/recording.ts';
import type { NativeCaptionResult } from './native-caption-adapter.ts';
import { createChunkedCaptionOpener } from './chunked-caption-adapter.ts';

// 与适配器同口径：2.5s 块 = 80,000 字节；每帧 100ms = 3,200 字节。
const chunkBytes = Math.round(aiCapabilities.asr.chunkMs * captionLimits.sampleRate / 1_000) * recordingLimits.bytesPerSample;
const frame = Buffer.alloc(3_200, 1);
const framesPerChunk = chunkBytes / frame.byteLength;

type FetchCall = { index: number; done: Promise<unknown>; resolve: (value: unknown) => void; sent: boolean };

function fakeFetch() {
  const calls: FetchCall[] = [];
  const fetcher = ((_url: string | URL | Request, init?: RequestInit) => {
    JSON.parse(String(init?.body ?? '{}'));
    let resolve!: (value: unknown) => void;
    const done = new Promise<unknown>(res => { resolve = res; });
    calls.push({ index: calls.length, done, resolve, sent: false });
    return done;
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

function ok(text: string, begin = 0, end = 1_000) {
  return {
    ok: true, status: 200,
    async json() { return { output: { sentence: { begin_time: begin, end_time: end, text } } }; },
  };
}

function sessionWith(fetcher: typeof fetch) {
  const results: NativeCaptionResult[] = [];
  const errors: Error[] = [];
  const opener = createChunkedCaptionOpener(fetcher);
  return {
    results, errors,
    open: (signal: AbortSignal) => opener(
      { apiKey: 'test-key' },
      result => results.push(result),
      error => errors.push(error),
      signal,
    ),
  };
}

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

test('write() 不等待识别往返，且最多 2 块并行、结果严格按块顺序提交', async () => {
  const { calls, fetcher } = fakeFetch();
  const s = sessionWith(fetcher);
  const session = await s.open(new AbortController().signal);
  try {
    // 写满 2 块：write() 必须在 HTTP 未返回前就 resolve，不能阻塞音频路径。
    for (let i = 0; i < framesPerChunk * 2; i += 1) await session.write(frame);
    assert.equal(calls.length, 2, '两块应同时在途');
    assert.equal(session.pending?.(), true);
    // 第 3 块只能排队等待在途槽位。
    for (let i = 0; i < framesPerChunk; i += 1) await session.write(frame);
    assert.equal(calls.length, 2);

    // 第 2 块先返回：不能越过第 1 块提交。
    calls[1]!.resolve(ok('第二块'));
    await tick();
    assert.equal(s.results.length, 0, '后完成块必须等前序块');
    calls[0]!.resolve(ok('第一块'));
    await tick();
    assert.deepEqual(s.results.map(item => item.text), ['第一块', '第二块']);
    assert.equal(calls.length, 3, '前序完成后应立即启动排队块');
    calls[2]!.resolve(ok('第三块'));
    await tick();
    assert.deepEqual(s.results.map(item => item.text), ['第一块', '第二块', '第三块']);
    assert.equal(session.pending?.(), false);
    assert.deepEqual(s.errors, []);
    // 时间轴按块起点 + 块内相对时间映射：第 2 块从 2.5s 开始。
    assert.equal(s.results[1]!.startMs, 2_500);
    assert.equal(s.results[1]!.endMs, 3_500);
  } finally {
    session.close();
  }
});

test('请求失败只上报一次错误，且不再伪造字幕；后续 write 直接报错', async () => {
  const { calls, fetcher } = fakeFetch();
  const s = sessionWith(fetcher);
  const session = await s.open(new AbortController().signal);
  try {
    for (let i = 0; i < framesPerChunk; i += 1) await session.write(frame);
    calls[0]!.resolve({ ok: false, status: 503, async json() { return {}; } });
    await tick();
    assert.equal(s.errors.length, 1);
    assert.deepEqual(s.results, []);
    await assert.rejects(() => session.write(frame));
  } finally {
    session.close();
  }
});

test('finish() 把足够的尾块送识别并等待所有结果提交', async () => {
  const { calls, fetcher } = fakeFetch();
  const s = sessionWith(fetcher);
  const session = await s.open(new AbortController().signal);
  try {
    // 1.5s 音频：不足一块但 ≥1s，收尾时应作为尾块提交。
    for (let i = 0; i < 15; i += 1) await session.write(frame);
    assert.equal(calls.length, 0);
    let finished = false;
    const finishing = session.finish().then(() => { finished = true; });
    await tick();
    assert.equal(calls.length, 1, '尾块应进入识别');
    assert.equal(finished, false, 'finish 必须等在途请求完成');
    calls[0]!.resolve(ok('尾句', 0, 1_500));
    await finishing;
    assert.equal(finished, true);
    assert.deepEqual(s.results.map(item => item.text), ['尾句']);
    assert.equal(s.results[0]!.startMs, 0);
    assert.equal(s.results[0]!.endMs, 1_500);
  } finally {
    session.close();
  }
});

test('队列过载丢最旧块保住新鲜音频，且不阻塞后续块的顺序提交', async () => {
  const { calls, fetcher } = fakeFetch();
  const s = sessionWith(fetcher);
  const session = await s.open(new AbortController().signal);
  try {
    // 写 15 块：2 块在途 + 12 块排队，第 15 块入队时丢最旧排队块（第 3 块）。
    for (let i = 0; i < framesPerChunk * 15; i += 1) await session.write(frame);
    assert.equal(calls.length, 2);
    // 逐块放行：每放行一个在途请求，排队块补齐新请求。
    const released = new Set<number>();
    for (let guard = 0; guard < 200 && s.results.length < 14; guard += 1) {
      const next = calls.find(call => !released.has(call.index));
      if (!next) break;
      released.add(next.index);
      next.resolve(ok(`块${next.index + 1}`));
      await tick(5);
    }
    // 共 15 块，丢 1 块（第 3 块），其余 14 块按序提交。
    assert.equal(calls.length, 14, '被丢弃的块不应发起请求');
    // 请求序号连续 1..14：丢的是排队最旧的第 3 块，后续块依次补位且按序提交。
    assert.deepEqual(s.results.map(item => item.text), Array.from({ length: 14 }, (_item, index) => `块${index + 1}`));
    assert.equal(session.pending?.(), false);
  } finally {
    session.close();
  }
});
