import type { ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import type { ModelChatMessage } from '../agent/local-chat-model.ts';
import type { CorrectionProposal, ProposeCorrection } from './caption-correction.ts';

/**
 * 逐字稿纠错的语义提议层。
 *
 * 这里只做三件事：拼提示词、调已有模型客户端、解析 JSON。
 * 落地判断（该不该改、改多少算过分）全部交给 correction-gate，
 * 所以本文件里看不到任何「阈值」「白名单」——那些属于闸门，不属于提示词。
 */

/**
 * 提示词的核心是把模型约束成「校对器」而不是「编辑」。
 * 不加第 2 条时，模型几乎一定会顺手润色口语、补主语、拆长句，
 * 那样得到的不是逐字稿，而是改写稿——会议材料不能这么产出。
 */
export const correctionSystemPrompt = [
  '你是中文会议逐字稿的校对器。输入是一句语音识别结果，可能因方言口音、连读、吞音、咬字不清出现同音或近音错字，也可能把专有名词切碎。',
  '规则：',
  '1. 只修正同音/近音错别字、被助词或空格切碎的热词、明显的识别断字。',
  '2. 严禁改写句式、压缩、扩写、调整语序、补全省略成分，也不要润色口语或加标点风格化。',
  '3. 数字、金额、日期、人名必须原样保留；无法确定时保留原文，不要猜。',
  '4. 若人名/数字/术语存在无法从上下文确定的歧义，把 needsConfirm 设为 true，且不要改动那一处。',
  '5. 不需要修改时，text 必须与输入完全一致。',
  '只输出严格 JSON，不要解释，不要 Markdown 代码块：',
  '{"text":"修正后的整句","edits":[{"start":3,"end":4,"from":"副","to":"复"}],"confidence":0.92,"needsConfirm":false}',
  'edits 的 start/end 是原文中的字符下标（左闭右开），from 是原文片段，to 是修正后片段。',
].join('\n');

export function buildCorrectionMessages(
  rawText: string, { context = [], topic = '', speaker = '' }: { context?: readonly string[]; topic?: string; speaker?: string },
): ModelChatMessage[] {
  const lines = [
    topic ? `会议主题：${topic}` : '',
    speaker ? `讲者：${speaker}` : '',
    context.length ? `前文（仅用于消歧，绝不要合并进输出）：${context.slice(-3).join(' / ')}` : '',
    `待校对本句：${rawText}`,
  ].filter(Boolean);
  return [
    { role: 'system', content: correctionSystemPrompt },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** 模型可能仍会套代码块或前后加话，这里做一次宽容但严格的解析；不合法就当作没有提议。 */
export function parseCorrectionProposal(raw: string): CorrectionProposal | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.text !== 'string') return null;
  const edits = Array.isArray(record.edits)
    ? record.edits.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return [];
      const edit = entry as Record<string, unknown>;
      if (typeof edit.start !== 'number' || typeof edit.end !== 'number') return [];
      return [{ start: edit.start, end: edit.end, from: String(edit.from ?? ''), to: String(edit.to ?? ''), reason: '语义纠错', confidence: typeof edit.confidence === 'number' ? edit.confidence : 0.8 }];
    })
    : undefined;
  return {
    text: record.text,
    edits,
    confidence: typeof record.confidence === 'number' ? record.confidence : undefined,
    needsConfirm: record.needsConfirm === true,
  };
}

export interface ModelCorrectionDependencies {
  /** 返回当前已配置的模型；每次纠错现取，用户改设置后立即生效。 */
  listProviders: () => readonly ProviderConfiguration[];
  /** 已配置的流式对话客户端（与对话/纪要共用同一实现）。 */
  stream: (provider: ProviderConfiguration, messages: ModelChatMessage[], signal: AbortSignal,
    options: { credential: string | undefined; requireComplete?: boolean }) => AsyncGenerator<string>;
  readCredential: () => string | undefined;
  readMeetingContext?: (meetingId: string) => { topic?: string; speaker?: string };
  /** 单次纠错的时间上限；超时按「无提议」处理。 */
  timeoutMs?: number;
}

/**
 * 构造语义提议函数。没有可用模型或没有凭证时返回 undefined，
 * 纠错器会自动降级为纯规则层，不会因缺 Key 而报错或阻塞定稿。
 */
export function createModelCorrectionPropose({
  listProviders, stream, readCredential, readMeetingContext, timeoutMs = 4_000,
}: ModelCorrectionDependencies): ProposeCorrection | undefined {
  if (!readCredential()) return undefined;
  return async request => {
    const provider = listProviders().find(isUsable);
    if (!provider) return null;
    const { topic, speaker } = readMeetingContext?.(request.meetingId) ?? {};
    const messages = buildCorrectionMessages(request.rawText, { context: request.context, topic, speaker });
    let raw = '';
    for await (const chunk of stream(provider, messages, AbortSignal.timeout(timeoutMs), {
      credential: readCredential(), requireComplete: true,
    })) {
      raw += chunk;
    }
    return parseCorrectionProposal(raw);
  };
}

function isUsable(provider: ProviderConfiguration): boolean {
  return provider.credentialStatus === 'available' && provider.capabilities.includes('chat');
}
