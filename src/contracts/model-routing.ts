/**
 * 模型路由配置（唯一来源）：场景 → 通道（主 / 备），通道 → 并发、排队、重试与熔断上限。
 *
 * 通道与凭据（凭据读取见 src/server/modules/settings/qianwen-credential.ts）：
 * - tokenPlan：千问 Token Plan Key（`sk-sp-`）→ Token Plan 专属端点，模型取 aiCapabilities 对应场景值。
 * - metered：千问按量 Key（`sk-` / `sk-ws-`，非 `sk-sp-`）→ 千问按量兼容端点，按量计费。
 *   未配置按量 Key 时该通道不可用，路由自动落到备用通道（Token Plan），行为与分流前一致。
 *
 * 场景（与业务调用点一一对应）：
 * - bot.reply / bot.summary / bot.post / assessment：量大、短文本、容错高 → 主走按量，失败 / 限流回落 Token Plan。
 * - minutes：长上下文、质量敏感、频率低 → 留在 Token Plan，不设备用（避免未经实测的模型产物进纪要）。
 *
 * 运行期可用环境变量覆盖（不改代码）：
 * - MYLUBAOBAO_METERED_MODEL：按量通道模型 ID
 * - MYLUBAOBAO_METERED_CONCURRENCY / MYLUBAOBAO_TOKEN_PLAN_CONCURRENCY：通道并发上限
 * 改默认值只改本文件。
 */

export type ModelChannelId = 'tokenPlan' | 'metered';

export type ModelScene = 'bot.reply' | 'bot.summary' | 'bot.post' | 'assessment' | 'minutes' | 'questionnaire.draft';

export interface ModelChannelPolicy {
  label: string;
  /** 对应读取哪类凭据：token-plan 只认 sk-sp-；metered 只认非 sk-sp-。 */
  keyKind: 'token-plan' | 'metered';
  /** 通道固定模型 ID；null 表示按场景取 aiCapabilities（Token Plan 现有配置）。 */
  model: string | null;
  /** 同时在途的模型请求上限（超出进入排队）。 */
  maxConcurrent: number;
  /** 排队上限（超出立即判定通道繁忙，转备用通道）。 */
  queueMax: number;
  /** 排队最长等待（毫秒），超时判定通道繁忙，转备用通道。 */
  queueWaitMs: number;
  /** 单通道失败后的重试次数（仅限未产出任何内容前的 429 / 5xx / 连接失败）。 */
  maxRetries: number;
  /** 首次重试等待（指数退避基数，毫秒）。 */
  retryBaseMs: number;
  /** 连续失败达到阈值后熔断该通道。 */
  circuitFailureThreshold: number;
  /** 熔断冷却（毫秒），过后放行探测请求，成功即恢复。 */
  circuitCooldownMs: number;
}

export interface SceneRoute {
  primary: ModelChannelId;
  fallback: ModelChannelId | null;
}

export interface ModelRouting {
  channels: Record<ModelChannelId, ModelChannelPolicy>;
  routes: Record<ModelScene, SceneRoute>;
}

export const modelChannels: Record<ModelChannelId, ModelChannelPolicy> = {
  tokenPlan: {
    label: '千问 Token Plan',
    keyKind: 'token-plan',
    // Token Plan 个人版并发档位有限（Lite 1–2 / Pro 6–8），并发与纪要等共用同一 Key，按保守值兜底。
    model: null,
    maxConcurrent: 4,
    queueMax: 80,
    queueWaitMs: 15_000,
    maxRetries: 1,
    retryBaseMs: 600,
    circuitFailureThreshold: 4,
    circuitCooldownMs: 30_000,
  },
  metered: {
    label: '千问按量',
    keyKind: 'metered',
    // 待真实按量 Key 实测后确认模型 ID；可用 MYLUBAOBAO_METERED_MODEL 覆盖。
    model: 'deepseek-v4.1-flash',
    maxConcurrent: 12,
    queueMax: 150,
    queueWaitMs: 25_000,
    maxRetries: 1,
    retryBaseMs: 400,
    circuitFailureThreshold: 5,
    circuitCooldownMs: 20_000,
  },
};

export const sceneRoutes: Record<ModelScene, SceneRoute> = {
  'bot.reply': { primary: 'metered', fallback: 'tokenPlan' },
  'bot.summary': { primary: 'metered', fallback: 'tokenPlan' },
  'bot.post': { primary: 'metered', fallback: 'tokenPlan' },
  assessment: { primary: 'metered', fallback: 'tokenPlan' },
  minutes: { primary: 'tokenPlan', fallback: null },
  // 问卷代写按用户要求明确只走千问 Token Plan（不回落按量通道）。
  'questionnaire.draft': { primary: 'tokenPlan', fallback: null },
};

/** 高频问题语义评估节奏：每批 20 条（受模型单次输出上限约束）、每 5 秒一批；100 条约 5 批、25 秒内评完（原 10 秒一批需 50 秒）。 */
export const assessmentTiming = { intervalMs: 5_000, batchSize: 20 } as const;

function envPositiveInt(env: Record<string, string | undefined>, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw || !/^\d{1,4}$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= 1 && value <= max ? value : fallback;
}

function envModelId(env: Record<string, string | undefined>, name: string, fallback: string): string {
  const raw = env[name]?.trim() ?? '';
  return /^[A-Za-z0-9._:-]{1,80}$/.test(raw) ? raw : fallback;
}

/** 解析运行期路由配置：默认值来自本文件，环境变量仅覆盖标量项。 */
export function resolveModelRouting(env: Record<string, string | undefined> = {}): ModelRouting {
  return {
    channels: {
      tokenPlan: {
        ...modelChannels.tokenPlan,
        maxConcurrent: envPositiveInt(env, 'MYLUBAOBAO_TOKEN_PLAN_CONCURRENCY', modelChannels.tokenPlan.maxConcurrent, 32),
      },
      metered: {
        ...modelChannels.metered,
        model: envModelId(env, 'MYLUBAOBAO_METERED_MODEL', modelChannels.metered.model ?? ''),
        maxConcurrent: envPositiveInt(env, 'MYLUBAOBAO_METERED_CONCURRENCY', modelChannels.metered.maxConcurrent, 64),
      },
    },
    routes: sceneRoutes,
  };
}
