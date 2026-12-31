import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import {
  resolveModelRouting, sceneRoutes, type ModelRouting, type ModelScene,
} from '../../../contracts/model-routing.ts';
import { ChatModelError, type ModelChatMessage } from './local-chat-model.ts';
import { createModelRouter, type ModelStream } from './model-router.ts';

const messages: ModelChatMessage[] = [{ role: 'user', content: '合成提问' }];

type Call = { model: string; credential: string | undefined; channel: string | undefined };

function routingWith(overrides: {
  metered?: Partial<ModelRouting['channels']['metered']>;
  tokenPlan?: Partial<ModelRouting['channels']['tokenPlan']>;
}): ModelRouting {
  const base = resolveModelRouting();
  return {
    channels: {
      tokenPlan: { ...base.channels.tokenPlan, ...overrides.tokenPlan },
      metered: { ...base.channels.metered, ...overrides.metered },
    },
    routes: sceneRoutes,
  };
}

function router(stream: ModelStream, options: {
  meteredKey?: string; qianwenKey?: string; routing?: ModelRouting; log?: (event: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}) {
  return createModelRouter({
    readCredential: kind => kind === 'metered' ? options.meteredKey : options.qianwenKey,
    stream,
    routing: options.routing ?? routingWith({}),
    log: options.log,
    delay: async () => undefined,
    random: () => 0.5,
    ...(options.now ? { now: options.now } : {}),
  });
}

async function collect(iterable: AsyncGenerator<string>): Promise<string> {
  let text = '';
  for await (const chunk of iterable) text += chunk;
  return text;
}

test('按场景路由：按量有 Key 时鲁宝宝走按量通道，纪要固定走 Token Plan', async () => {
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    yield '好的';
  };
  const r = router(stream, { meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1' });
  assert.equal(await collect(r.stream('bot.reply', messages, new AbortController().signal)), '好的');
  assert.equal(await collect(r.stream('minutes', messages, new AbortController().signal)), '好的');
  assert.equal(calls[0]?.channel, 'router-metered');
  assert.equal(calls[0]?.model, 'deepseek-v4.1-flash');
  assert.equal(calls[0]?.credential, 'sk-metered-1');
  assert.equal(calls[1]?.channel, 'router-tokenPlan');
  assert.equal(calls[1]?.model, aiCapabilities.minutes.model);
  assert.equal(calls[1]?.credential, 'sk-sp-plan-1');
  assert.equal(r.modelFor('bot.reply'), 'deepseek-v4.1-flash');
  assert.equal(r.modelFor('minutes'), aiCapabilities.minutes.model);
});

test('未配置按量 Key：自动回落 Token Plan，行为与分流前一致', async () => {
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    yield '回复';
  };
  const r = router(stream, { qianwenKey: 'sk-sp-plan-1' });
  assert.equal(await collect(r.stream('bot.reply', messages, new AbortController().signal)), '回复');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.channel, 'router-tokenPlan');
  assert.equal(calls[0]?.model, aiCapabilities.bot.model);
  assert.equal(r.available('bot.reply'), true);
  const snapshot = r.snapshot();
  assert.equal(snapshot.channels.metered.configured, false);
  assert.equal(snapshot.channels.tokenPlan.configured, true);
  assert.equal(snapshot.scenes['bot.reply'].metrics.metered.unavailable, 1);
  assert.equal(snapshot.scenes['bot.reply'].metrics.tokenPlan.succeeded, 1);
});

test('按量 429 先退避重试，重试成功不降级', async () => {
  const calls: Call[] = [];
  let attempts = 0;
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    attempts += 1;
    if (attempts === 1) throw new ChatModelError(502, 'CHAT_MODEL_RATE_LIMIT', '限流');
    yield '重试成功';
  };
  const r = router(stream, {
    meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1',
    routing: routingWith({ metered: { maxRetries: 1 } }),
  });
  assert.equal(await collect(r.stream('bot.reply', messages, new AbortController().signal)), '重试成功');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.channel), ['router-metered', 'router-metered']);
  const metrics = r.snapshot().scenes['bot.reply'].metrics.metered;
  assert.equal(metrics.attempts, 2);
  assert.equal(metrics.rateLimited, 1);
  assert.equal(metrics.retries, 1);
  assert.equal(metrics.succeeded, 1);
  assert.equal(r.snapshot().scenes['bot.reply'].metrics.tokenPlan.fallbacks, 0);
});

test('按量连续 429 耗尽重试后降级 Token Plan，并记录降级与冷却', async () => {
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    if (provider.id === 'router-metered') throw new ChatModelError(502, 'CHAT_MODEL_RATE_LIMIT', '限流');
    yield 'Token Plan 兜底';
  };
  const r = router(stream, {
    meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1',
    routing: routingWith({ metered: { maxRetries: 1, circuitFailureThreshold: 3 } }),
  });
  const text = await collect(r.stream('bot.reply', messages, new AbortController().signal));
  assert.equal(text, 'Token Plan 兜底');
  assert.deepEqual(calls.map(call => call.channel), ['router-metered', 'router-metered', 'router-tokenPlan']);
  const snapshot = r.snapshot();
  assert.equal(snapshot.scenes['bot.reply'].metrics.metered.rateLimited, 2);
  assert.equal(snapshot.scenes['bot.reply'].metrics.metered.retries, 1);
  assert.equal(snapshot.scenes['bot.reply'].metrics.tokenPlan.fallbacks, 1);
  assert.equal(snapshot.scenes['bot.reply'].metrics.tokenPlan.succeeded, 1);
});

test('已输出部分内容后出错：不重试、不降级，直接把错误交给上层', async () => {
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider) {
    calls.push({ model: provider.modelId, credential: undefined, channel: provider.id });
    if (provider.id === 'router-metered') {
      yield '前半句';
      throw new ChatModelError(502, 'CHAT_MODEL_TRUNCATED', '连接中断');
    }
    yield '不应被调用';
  };
  const r = router(stream, { meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1' });
  let received = '';
  await assert.rejects(async () => {
    for await (const chunk of r.stream('bot.reply', messages, new AbortController().signal)) received += chunk;
  }, (error: unknown) => error instanceof ChatModelError && error.code === 'CHAT_MODEL_TRUNCATED');
  assert.equal(received, '前半句');
  assert.deepEqual(calls.map(call => call.channel), ['router-metered']);
});

test('并发池打满且禁止排队时判繁忙并立即转备用通道', async () => {
  let releaseFirst: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    if (provider.id === 'router-metered') {
      await gate;
      yield '按量完成';
      return;
    }
    yield '备用完成';
  };
  const r = router(stream, {
    meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1',
    routing: routingWith({ metered: { maxConcurrent: 1, queueMax: 0, queueWaitMs: 50 } }),
  });
  const first = collect(r.stream('bot.reply', messages, new AbortController().signal));
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = await collect(r.stream('bot.reply', messages, new AbortController().signal));
  assert.equal(second, '备用完成');
  releaseFirst?.();
  assert.equal(await first, '按量完成');
  const snapshot = r.snapshot();
  assert.equal(snapshot.scenes['bot.reply'].metrics.metered.busy, 1);
  assert.equal(snapshot.scenes['bot.reply'].metrics.tokenPlan.fallbacks, 1);
});

test('连续失败熔断：冷却期内直接走备用，冷却后放行探测，成功即恢复', async () => {
  let clock = 1_000;
  let meteredFails = true;
  const calls: Call[] = [];
  const events: string[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    if (provider.id === 'router-metered' && meteredFails) throw new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', '挂了');
    yield provider.id === 'router-metered' ? '按量恢复' : '备用';
  };
  const r = router(stream, {
    meteredKey: 'sk-metered-1', qianwenKey: 'sk-sp-plan-1',
    routing: routingWith({ metered: { maxRetries: 0, circuitFailureThreshold: 2, circuitCooldownMs: 1_000 } }),
    log: event => events.push(event),
    now: () => clock,
  });
  const signal = new AbortController().signal;
  assert.equal(await collect(r.stream('bot.reply', messages, signal)), '备用');
  assert.equal(r.snapshot().channels.metered.consecutiveFailures, 1);
  assert.equal(await collect(r.stream('bot.reply', messages, signal)), '备用');
  assert.equal(r.snapshot().channels.metered.circuitOpen, true);
  assert.equal(events.includes('model_route_circuit_open'), true);
  const beforeSkip = calls.length;
  assert.equal(await collect(r.stream('bot.reply', messages, signal)), '备用');
  assert.equal(calls.length, beforeSkip + 1, '熔断期间不请求按量通道');
  assert.equal(calls.at(-1)?.channel, 'router-tokenPlan');
  assert.equal(r.snapshot().scenes['bot.reply'].metrics.metered.circuitSkips, 1);

  clock += 1_001;
  meteredFails = false;
  assert.equal(await collect(r.stream('bot.reply', messages, signal)), '按量恢复');
  assert.equal(r.snapshot().channels.metered.circuitOpen, false);
  assert.equal(r.snapshot().channels.metered.consecutiveFailures, 0);
});

test('streamFor 返回与 streamQianwenChat 同形的包装，忽略外部 provider 与 credential', async () => {
  const calls: Call[] = [];
  const stream: ModelStream = async function* (provider, _messages, _signal, { credential }) {
    calls.push({ model: provider.modelId, credential, channel: provider.id });
    yield '包装输出';
  };
  const r = router(stream, { qianwenKey: 'sk-sp-plan-1' });
  const wrapped = r.streamFor('assessment');
  const external = {
    id: 'question-assessment', name: '高频问题评估', protocol: 'openai-compatible' as const,
    baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1', modelId: 'ignored-model',
    credentialRef: 'MYLUBAOBAO_MODEL_KEY_QIANWEN', capabilities: ['chat' as const], revision: 0,
    credentialStatus: 'available' as const,
  };
  const text = await collect(wrapped(external, messages, new AbortController().signal, { credential: 'sk-wrong-key' }));
  assert.equal(text, '包装输出');
  assert.equal(calls[0]?.channel, 'router-tokenPlan');
  assert.equal(calls[0]?.model, aiCapabilities.bot.model);
  assert.equal(calls[0]?.credential, 'sk-sp-plan-1');
  // 只有按量 Key 时，Token Plan 场景（纪要）不可用，但鲁宝宝/评估场景可用。
  const meteredOnly = router(stream, { meteredKey: 'sk-metered-1' });
  assert.equal(meteredOnly.available('minutes'), false);
  assert.equal(meteredOnly.available('assessment'), true);
  const sceneCheck: ModelScene[] = ['bot.reply', 'bot.summary', 'bot.post', 'assessment', 'minutes'];
  for (const scene of sceneCheck) assert.equal(meteredOnly.snapshot().scenes[scene].metrics != null, true);
});
