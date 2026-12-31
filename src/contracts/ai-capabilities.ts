/**
 * 统一 AI 能力注册表。
 *
 * 千问 Token Plan 用单个 sk-sp- Key 覆盖全部能力，但每个能力的端点与协议不同：
 * - LLM / 视觉理解：OpenAI 兼容的 /compatible-mode/v1/chat/completions
 * - 语音合成 TTS：DashScope 风格的 /api/v1/services/audio/tts/SpeechSynthesizer
 * - 语音识别 ASR：DashScope 风格的 /api/v1/services/aigc/multimodal-generation/generation
 *
 * 全部端点与模型 ID 集中于此，任何模块都从这里取用；换 Key / 换套餐只改这一处。
 * 以下端点与模型 ID 均经 2026-12-09 用真实 sk-sp- Key 实测通过。
 */
export const tokenPlanHost = 'https://token-plan.maas.qianwenaiapi.com';

export const aiCapabilities = {
  /** 文本对话与会议纪要：OpenAI 兼容流式 chat completions。 */
  chat: {
    baseUrl: `${tokenPlanHost}/compatible-mode/v1`,
    model: 'qwen3.8-flash',
  },
  /**
   * 会议纪要专用模型：2026-12-29 复测（真实 Key + 真实课堂字幕，enable_thinking:false）：
   * qwen4-max 实时纪要 4.1–4.7s、整段总结 3.7–5.3s，稳定识别主题切换（topicShift），课间闲聊照常提炼；
   * qwen3.8-max 4.9–5.3s 未识别主题切换且把课间闲聊整段 skip；deepseek-v4.1-flash-1214 1.5–2.1s 但要点偏少；
   * glm-5.4 / 5.3 强制 enable_thinking=true，与当前统一请求参数不兼容。纪要统一用能力最强的 qwen4-max。
   * 与聊天 / 学伴模型分开配置，改这里不影响 Agent 对话。
   */
  minutes: {
    baseUrl: `${tokenPlanHost}/compatible-mode/v1`,
    model: 'qwen4-max',
  },
  /**
   * AI 学伴（鲁宝宝）回复模型，同时用于阶段小结、主动发文与高频问题评估：
   * 2026-12-29 用真实提示词 + 真实课堂字幕对 3 类提问复测（enable_thinking:false）：
   * qwen4-max 首字 1.0–1.3s / 总 3.0–4.6s，推理最完整、例子多；qwen3.7-max 0.7–0.9s / 2.8–3.4s，字数最合规但内容较浅；
   * qwen3.8-flash 0.5–0.8s / 1.5–3.7s 但内容浅；deepseek-v4.1-flash-1214 出现 25s 超时不稳定。
   * 按用户确认换用能力最强的 qwen4-max（回复上限 320 字截断，超时上限 20s）。与纪要 / 聊天模型分开配置。
   */
  bot: {
    baseUrl: `${tokenPlanHost}/compatible-mode/v1`,
    model: 'qwen4-max',
  },
  /** 视觉理解（名单 OCR 复用此能力，Token Plan 无独立 qwen-vl-ocr）。 */
  vision: {
    baseUrl: `${tokenPlanHost}/compatible-mode/v1`,
    model: 'qwen3.8-flash',
  },
  /**
   * 问卷 AI 代写（场景 questionnaire.draft，只走 Token Plan）：
   * 2026-12-31 用真实 Token Plan Key（sk-sp-）+ 3 个主题（6/6/5 题）实测（enable_thinking:false, max_tokens 2048）：
   * qwen4-max 5.5–9.4s、3/3 合法 JSON、归一化后 6/6/5 题全部合格；qwen3.8-flash 5.0–6.2s、同样 3/3 合法 JSON。
   * 两者均稳定；选推理更完整的 qwen4-max（超时上限 25s，见 questionnaire-ai.ts）。
   */
  questionnaire: {
    baseUrl: `${tokenPlanHost}/compatible-mode/v1`,
    model: 'qwen4-max',
  },
  /** 语音合成：响应 output.audio.url，需下载后转成 WAV。 */
  tts: {
    endpoint: `${tokenPlanHost}/api/v1/services/audio/tts/SpeechSynthesizer`,
    model: 'qwen-audio-3.0-tts-plus',
    voice: 'longanhuan_v3.6',
    format: 'wav',
    sampleRate: 16_000,
  },
  /** 非实时语音识别：Token Plan 无流式模型，字幕按分块调用此端点（实测 2.5s 块约 0.5s、5s 块约 1s 返回）。 */
  asr: {
    endpoint: `${tokenPlanHost}/api/v1/services/aigc/multimodal-generation/generation`,
    model: 'qwen-audio-3.0-asr-flash',
    /** 分块时长；2.5 秒一块在识别质量（实测可比 5s 块少半句）与出句延迟间折中，配合 2 块流水线。 */
    chunkMs: 2_500,
  },
} as const;

