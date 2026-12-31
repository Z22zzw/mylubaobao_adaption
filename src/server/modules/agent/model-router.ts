/**
 * 模型路由器：场景 → 通道（主 / 备），带并发限流、排队上限、429/5xx 退避重试、熔断与自动降级。
 *
 * 所有课堂内的模型调用（鲁宝宝回复 / 阶段小结 / 主动发文、高频问题评估、课堂纪要）都经过这里：
 * - 先按场景路由表（contracts/model-routing.ts）选主通道；主通道没配 Key、熔断或繁忙时转备用通道；
 * - 每个通道独立并发池（maxConcurrent）与排队上限（queueMax / queueWaitMs），超出即判繁忙并转备用；
 * - 只在尚未向调用方输出任何内容前重试 / 降级（429、5xx、连接失败、凭据类错误），避免拼接半截回复；
 * - 连续失败达到阈值熔断该通道，冷却后放行探测请求，成功即恢复；
 * - 统计按「场景 × 通道」累计，供 GET /api/model-routing/stats 与日志验收（压测看 429 / 降级 / 排队）。
 */
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { qianwenBaseUrl, qianwenCredentialRef, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import {
  resolveModelRouting, type ModelChannelId, type ModelChannelPolicy, type ModelRouting, type ModelScene,
} from '../../../contracts/model-routing.ts';
import { ChatModelError, streamQianwenChat, type ModelChatMessage } from './local-chat-model.ts';

export type ModelStream = typeof streamQianwenChat;
export type CredentialKind = 'token-plan' | 'metered';

export interface ModelRouterDeps {
  /** 按凭据类型读取 Key：token-plan 只返回 sk-sp-，metered 只返回非 sk-sp-。 */
  readCredential: (kind: CredentialKind) => string | undefined;
  /** 底层模型流（默认真实千问流，测试可注入）。 */
  stream?: ModelStream;
  routing?: ModelRouting;
  now?: () => number;
  log?: (event: string, detail: Record<string, unknown>) => void;
  /** 退避等待（测试可注入即时返回）。 */
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface SceneChannelMetrics {
  attempts: number;
  succeeded: number;
  failed: number;
  rateLimited: number;
  timeouts: number;
  busy: number;
  unavailable: number;
  retries: number;
  fallbacks: number;
  circuitSkips: number;
  latencyAvgMs: number;
  latencyMaxMs: number;
  p50Ms: number;
  p95Ms: number;
}

export interface ChannelSnapshot {
  label: string;
  configured: boolean;
  maxConcurrent: number;
  active: number;
  queued: number;
  circuitOpen: boolean;
  circuitOpenUntil: number;
  consecutiveFailures: number;
  circuitOpenedCount: number;
}

export interface SceneSnapshot {
  primary: ModelChannelId;
  fallback: ModelChannelId | null;
  model: string;
  metrics: Record<ModelChannelId, SceneChannelMetrics>;
}

export interface ModelRouterSnapshot {
  generatedAt: number;
  channels: Record<ModelChannelId, ChannelSnapshot>;
  scenes: Record<ModelScene, SceneSnapshot>;
}

export interface ModelRouter {
  /** 一次完整路由调用：按场景选通道、限流、重试、降级并产出回复流。 */
  stream(
    scene: ModelScene, messages: ModelChatMessage[], signal: AbortSignal,
    options?: { requireComplete?: boolean; maxTokens?: number },
  ): AsyncGenerator<string>;
  /** 适配既有 `streamQianwenChat` 形状的包装：provider / credential 参数忽略，按场景路由。 */
  streamFor(scene: ModelScene): ModelStream;
  /** 该场景当前是否有可用通道（有任意一个通道配了 Key）。 */
  available(scene: ModelScene): boolean;
  /** 该场景当前首选通道实际使用的模型 ID。 */
  modelFor(scene: ModelScene): string;
  snapshot(): ModelRouterSnapshot;
  shutdown(): void;
}

interface ChannelWaiter {
  grant: () => void;
  reject: (error: Error) => void;
}

interface ChannelRuntime {
  policy: ModelChannelPolicy;
  active: number;
  queue: ChannelWaiter[];
  consecutiveFailures: number;
  openUntil: number;
  circuitOpenedCount: number;
  /** 通道被熔断跳过时用于拒绝，不参与排队。 */
  circuitLoggedAt: number;
}

const orderedScenes: ModelScene[] = ['bot.reply', 'bot.summary', 'bot.post', 'assessment', 'minutes', 'questionnaire.draft'];
const channelIds: ModelChannelId[] = ['tokenPlan', 'metered'];
const maxSamples = 200;

function createMetrics(): SceneChannelMetrics {
  return {
    attempts: 0, succeeded: 0, failed: 0, rateLimited: 0, timeouts: 0, busy: 0, unavailable: 0,
    retries: 0, fallbacks: 0, circuitSkips: 0, latencyAvgMs: 0, latencyMaxMs: 0, p50Ms: 0, p95Ms: 0,
  };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
}

function isRetriable(error: unknown): boolean {
  return error instanceof ChatModelError &&
    (error.code === 'CHAT_MODEL_RATE_LIMIT' || error.code === 'CHAT_MODEL_UNAVAILABLE');
}

function errorCode(error: unknown): string {
  return error instanceof ChatModelError ? error.code : 'unknown';
}

function defaultDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 场景默认模型（沿用现有 aiCapabilities，改模型不改路由）。 */
function sceneDefaultModel(scene: ModelScene): string {
  switch (scene) {
    case 'minutes': return aiCapabilities.minutes.model;
    case 'questionnaire.draft': return aiCapabilities.questionnaire.model;
    case 'bot.reply':
    case 'bot.summary':
    case 'bot.post':
    case 'assessment': return aiCapabilities.bot.model;
  }
}

function providerFor(scene: ModelScene, channelId: ModelChannelId, policy: ModelChannelPolicy): ProviderConfiguration {
  return {
    id: `router-${channelId}`,
    name: policy.label,
    protocol: 'openai-compatible',
    baseUrl: qianwenBaseUrl,
    modelId: policy.model || sceneDefaultModel(scene),
    credentialRef: qianwenCredentialRef,
    capabilities: ['chat'],
    revision: 0,
    credentialStatus: 'available',
  };
}

function cancelled(): ChatModelError {
  return new ChatModelError(499, 'CHAT_MODEL_CANCELLED', '已停止生成。');
}

function busy(): ChatModelError {
  return new ChatModelError(503, 'CHAT_MODEL_BUSY', '模型通道繁忙，请稍后再试。');
}

export function createModelRouter(deps: ModelRouterDeps): ModelRouter {
  const routing = deps.routing ?? resolveModelRouting();
  const baseStream: ModelStream = deps.stream ?? streamQianwenChat;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const delay = deps.delay ?? defaultDelay;
  const random = deps.random ?? Math.random;
  const startedAt = now();
  let closed = false;

  const channels = new Map<ModelChannelId, ChannelRuntime>();
  for (const id of channelIds) channels.set(id, {
    policy: routing.channels[id], active: 0, queue: [], consecutiveFailures: 0,
    openUntil: 0, circuitOpenedCount: 0, circuitLoggedAt: 0,
  });
  const metrics = new Map<ModelScene, Map<ModelChannelId, SceneChannelMetrics>>();
  for (const scene of orderedScenes) {
    metrics.set(scene, new Map(channelIds.map(id => [id, createMetrics()])));
  }
  const samples = new Map<ModelScene, Map<ModelChannelId, number[]>>();
  for (const scene of orderedScenes) {
    samples.set(scene, new Map(channelIds.map(id => [id, []])));
  }

  function metric(scene: ModelScene, channelId: ModelChannelId): SceneChannelMetrics {
    return metrics.get(scene)!.get(channelId)!;
  }

  function credentialFor(policy: ModelChannelPolicy): string | undefined {
    return deps.readCredential(policy.keyKind);
  }

  function circuitOpen(runtime: ChannelRuntime): boolean {
    if (runtime.consecutiveFailures < runtime.policy.circuitFailureThreshold) return false;
    if (now() < runtime.openUntil) return true;
    // 冷却结束：放行一次探测，再失败立即重新熔断。
    runtime.consecutiveFailures = runtime.policy.circuitFailureThreshold - 1;
    return false;
  }

  function markSuccess(runtime: ChannelRuntime) {
    runtime.consecutiveFailures = 0;
    runtime.openUntil = 0;
  }

  function markFailure(runtime: ChannelRuntime, scene: ModelScene) {
    runtime.consecutiveFailures += 1;
    if (runtime.consecutiveFailures < runtime.policy.circuitFailureThreshold) return;
    runtime.openUntil = now() + runtime.policy.circuitCooldownMs;
    runtime.circuitOpenedCount += 1;
    // 熔断日志按冷却窗口节流，避免每请求刷一条。
    if (now() - runtime.circuitLoggedAt >= runtime.policy.circuitCooldownMs) {
      runtime.circuitLoggedAt = now();
      log('model_route_circuit_open', {
        channel: runtime.policy.label, scene, failures: runtime.consecutiveFailures,
        cooldownMs: runtime.policy.circuitCooldownMs,
      });
    }
  }

  function recordLatency(scene: ModelScene, channelId: ModelChannelId, ms: number) {
    const target = metric(scene, channelId);
    target.latencyMaxMs = Math.max(target.latencyMaxMs, Math.round(ms));
    const list = samples.get(scene)!.get(channelId)!;
    list.push(ms);
    if (list.length > maxSamples) list.shift();
  }

  function acquire(runtime: ChannelRuntime, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(cancelled()); return; }
      const release = () => {
        const next = runtime.queue.shift();
        if (next) next.grant();
        else runtime.active = Math.max(0, runtime.active - 1);
      };
      if (runtime.active < runtime.policy.maxConcurrent) {
        runtime.active += 1;
        resolve(release);
        return;
      }
      if (runtime.queue.length >= runtime.policy.queueMax) { reject(busy()); return; }

      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const index = runtime.queue.indexOf(waiter);
        if (index >= 0) runtime.queue.splice(index, 1);
      };
      const waiter: ChannelWaiter = {
        grant: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) { reject(cancelled()); return; }
          runtime.active += 1;
          resolve(release);
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(cancelled());
      const timer = setTimeout(() => waiter.reject(busy()), runtime.policy.queueWaitMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      runtime.queue.push(waiter);
    });
  }

  function available(scene: ModelScene): boolean {
    const route = routing.routes[scene];
    for (const id of [route.primary, route.fallback]) {
      if (!id) continue;
      if (credentialFor(routing.channels[id])) return true;
    }
    return false;
  }

  function modelFor(scene: ModelScene): string {
    const route = routing.routes[scene];
    for (const id of [route.primary, route.fallback]) {
      if (!id) continue;
      const policy = routing.channels[id];
      if (!credentialFor(policy)) continue;
      return policy.model || sceneDefaultModel(scene);
    }
    return routing.channels[route.primary].model || sceneDefaultModel(scene);
  }

  async function* stream(
    scene: ModelScene, messages: ModelChatMessage[], signal: AbortSignal,
    options: { requireComplete?: boolean; maxTokens?: number } = {},
  ): AsyncGenerator<string> {
    const route = routing.routes[scene];
    const chain = [route.primary, route.fallback].filter((id): id is ModelChannelId => id !== null);
    let lastError: unknown;

    for (let rank = 0; rank < chain.length; rank += 1) {
      if (closed) throw cancelled();
      const channelId = chain[rank]!;
      const runtime = channels.get(channelId)!;
      const policy = runtime.policy;
      const sceneMetric = metric(scene, channelId);
      const credential = credentialFor(policy);
      if (!credential) {
        lastError = new ChatModelError(400, 'CHAT_MODEL_CREDENTIAL', '未配置模型 Key。');
        sceneMetric.unavailable += 1;
        if (rank < chain.length - 1) metric(scene, chain[rank + 1]!).fallbacks += 1;
        continue;
      }
      if (circuitOpen(runtime)) {
        sceneMetric.circuitSkips += 1;
        lastError = new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', `${policy.label}通道已熔断，暂时不可用。`);
        if (rank < chain.length - 1) metric(scene, chain[rank + 1]!).fallbacks += 1;
        continue;
      }

      for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
        if (closed) throw cancelled();
        if (signal.aborted) throw cancelled();
        let release: (() => void) | null = null;
        try {
          release = await acquire(runtime, signal);
        } catch (error) {
          lastError = error;
          sceneMetric.busy += 1;
          log('model_route_busy', {
            scene, channel: policy.label, active: runtime.active, queued: runtime.queue.length, reason: errorCode(error),
          });
          if (rank < chain.length - 1) {
            const nextId = chain[rank + 1]!;
            metric(scene, nextId).fallbacks += 1;
            log('model_route_fallback', {
              scene, from: policy.label, to: routing.channels[nextId].label, reason: errorCode(error),
            });
          }
          break;
        }
        const attemptStartedAt = now();
        let yielded = false;
        try {
          sceneMetric.attempts += 1;
          const provider = providerFor(scene, channelId, policy);
          for await (const chunk of baseStream(provider, messages, signal, {
            credential, ...(options.requireComplete ? { requireComplete: true } : {}),
            ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
          })) {
            yielded = true;
            yield chunk;
          }
          markSuccess(runtime);
          sceneMetric.succeeded += 1;
          recordLatency(scene, channelId, now() - attemptStartedAt);
          return;
        } catch (error) {
          const code = errorCode(error);
          if (code === 'CHAT_MODEL_RATE_LIMIT') sceneMetric.rateLimited += 1;
          if (code === 'CHAT_MODEL_TIMEOUT') sceneMetric.timeouts += 1;
          sceneMetric.failed += 1;
          if (yielded || signal.aborted || closed) {
            // 已输出内容或调用方已取消：不能重试 / 降级，直接把错误交给上层。
            throw error;
          }
          lastError = error;
          markFailure(runtime, scene);
          if (isRetriable(error) && attempt < policy.maxRetries) {
            sceneMetric.retries += 1;
            const backoff = Math.min(5_000, Math.round(
              policy.retryBaseMs * 2 ** attempt * (0.75 + 0.5 * random()),
            ));
            log('model_route_retry', {
              scene, channel: policy.label, attempt: attempt + 1, backoffMs: backoff, reason: code,
            });
            await delay(backoff, signal);
            if (signal.aborted) throw cancelled();
            continue;
          }
          if (rank < chain.length - 1) {
            const nextId = chain[rank + 1]!;
            metric(scene, nextId).fallbacks += 1;
            log('model_route_fallback', {
              scene, from: policy.label, to: routing.channels[nextId].label, reason: code,
            });
          }
          break;
        } finally {
          release();
        }
      }
    }
    throw lastError instanceof ChatModelError
      ? lastError
      : new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', '模型服务暂时无法回复，请稍后重试。');
  }

  function snapshot(): ModelRouterSnapshot {
    const channelSnapshots = {} as Record<ModelChannelId, ChannelSnapshot>;
    for (const id of channelIds) {
      const runtime = channels.get(id)!;
      channelSnapshots[id] = {
        label: runtime.policy.label,
        configured: !!credentialFor(runtime.policy),
        maxConcurrent: runtime.policy.maxConcurrent,
        active: runtime.active,
        queued: runtime.queue.length,
        circuitOpen: runtime.consecutiveFailures >= runtime.policy.circuitFailureThreshold && now() < runtime.openUntil,
        circuitOpenUntil: runtime.openUntil,
        consecutiveFailures: runtime.consecutiveFailures,
        circuitOpenedCount: runtime.circuitOpenedCount,
      };
    }
    const sceneSnapshots = {} as Record<ModelScene, SceneSnapshot>;
    for (const scene of orderedScenes) {
      const route = routing.routes[scene];
      const sceneMetrics = {} as Record<ModelChannelId, SceneChannelMetrics>;
      for (const id of channelIds) {
        const target = metric(scene, id);
        const list = [...(samples.get(scene)!.get(id) ?? [])].sort((a, b) => a - b);
        const avg = list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length) : 0;
        sceneMetrics[id] = {
          ...target, latencyAvgMs: avg, p50Ms: percentile(list, 0.5), p95Ms: percentile(list, 0.95),
        };
      }
      sceneSnapshots[scene] = {
        primary: route.primary, fallback: route.fallback, model: modelFor(scene), metrics: sceneMetrics,
      };
    }
    return { generatedAt: now() - startedAt, channels: channelSnapshots, scenes: sceneSnapshots };
  }

  return {
    stream,
    streamFor(scene) {
      return (_provider, messages, signal, options) =>
        stream(scene, messages, signal, {
          ...(options.requireComplete ? { requireComplete: true } : {}),
          ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
        });
    },
    available,
    modelFor,
    snapshot,
    shutdown() { closed = true; },
  };
}
