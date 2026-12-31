import type { ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import type { EventReflectionContent } from '../../../contracts/event.ts';
import { ChatModelError, validateQianwenChatProvider, type ModelChatMessage, type streamQianwenChat } from '../agent/local-chat-model.ts';

export class ReflectionError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

type Stream = typeof streamQianwenChat;

export interface ReflectionDependencies {
  /** 从已配置的千问聊天模型中选取；无可用模型时不伪造结果。 */
  getProvider: () => ProviderConfiguration | undefined;
  stream: Stream;
  readCredential: () => string | undefined;
}

export interface ReflectionInput {
  meetingTopic: string;
  segmentTitle: string;
  speaker: string;
  /** 已纠错的定稿字幕；这是唯一事实底座。 */
  transcript: readonly string[];
  /** 现场高频问题，供共学视角呼应听众关注；不是事实依据。 */
  audienceQuestions?: readonly string[];
  signal?: AbortSignal;
}

export interface ClusterQuestionInput {
  id: string;
  text: string;
  participantCount: number;
}

const maxTranscriptChars = 24_000;
const maxResponseChars = 8_000;
const minTranscriptChars = 40;
const fieldLimits = { insight: 600, mindset: 600, practice: 600, nextSteps: 600 } as const;

/** 提取模型输出中的 JSON 对象，容忍代码围栏和前后说明文字。 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new ReflectionError(502, 'REFLECTION_INVALID_OUTPUT', '模型未返回可解析的结构化结果，请重试。');
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new ReflectionError(502, 'REFLECTION_INVALID_OUTPUT', '模型返回的内容格式无效，请重试。');
  }
}

function cleanField(value: unknown, key: keyof typeof fieldLimits): string {
  if (typeof value !== 'string') throw new ReflectionError(502, 'REFLECTION_INVALID_OUTPUT', `共学感悟缺少「${key}」维度，请重试。`);
  const clean = value.trim().slice(0, fieldLimits[key]);
  if (!clean) throw new ReflectionError(502, 'REFLECTION_INVALID_OUTPUT', `共学感悟「${key}」维度为空，请重试。`);
  return clean;
}

function normalizeQuote(value: string) {
  return value.replace(/[\s，。、；：！？“”"'（）()【】\[\]]/g, '');
}

/** 只保留能在定稿字幕中逐字定位的引用，杜绝模型虚构事实出处。 */
export function verifyFacts(facts: unknown, transcript: readonly string[]): string[] {
  if (!Array.isArray(facts)) return [];
  const haystack = normalizeQuote(transcript.join(''));
  const accepted: string[] = [];
  for (const item of facts) {
    if (typeof item !== 'string') continue;
    const quote = item.trim().slice(0, 80);
    if (quote.length < 4) continue;
    const needle = normalizeQuote(quote);
    if (needle.length >= 4 && haystack.includes(needle) && !accepted.includes(quote)) accepted.push(quote);
    if (accepted.length >= 8) break;
  }
  return accepted;
}

export function parseReflectionResponse(raw: string, transcript: readonly string[]): EventReflectionContent {
  const parsed = extractJsonObject(raw);
  return {
    insight: cleanField(parsed.insight, 'insight'),
    mindset: cleanField(parsed.mindset, 'mindset'),
    practice: cleanField(parsed.practice, 'practice'),
    nextSteps: cleanField(parsed.nextSteps, 'nextSteps'),
    facts: verifyFacts(parsed.facts, transcript),
  };
}

export function parseClusterResponse(raw: string, validIds: ReadonlySet<string>) {
  const parsed = extractJsonObject(raw);
  if (!Array.isArray(parsed.clusters)) return [];
  const used = new Set<string>();
  const clusters: Array<{ title: string; summary: string; questionIds: string[]; participantCount: number }> = [];
  for (const item of parsed.clusters) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 40) : '';
    const summary = typeof entry.summary === 'string' ? entry.summary.trim().slice(0, 160) : '';
    if (!title || !Array.isArray(entry.questionIds)) continue;
    const questionIds: string[] = [];
    for (const rawId of entry.questionIds) {
      if (typeof rawId !== 'string' || !validIds.has(rawId) || used.has(rawId)) continue;
      used.add(rawId);
      questionIds.push(rawId);
    }
    if (!questionIds.length) continue;
    clusters.push({ title, summary, questionIds, participantCount: 0 });
  }
  return clusters;
}

async function consumeStream(stream: Stream, provider: ProviderConfiguration | undefined, messages: ModelChatMessage[],
  credential: string | undefined, signal: AbortSignal | undefined) {
  try {
    if (!provider) throw new ReflectionError(503, 'REFLECTION_PROVIDER_INVALID', '尚未配置可用的千问聊天模型。');
    validateQianwenChatProvider(provider, credential);
  } catch (error) {
    if (error instanceof ChatModelError) throw new ReflectionError(503, 'REFLECTION_PROVIDER_INVALID', error.message);
    throw error;
  }
  let response = '';
  const controller = new AbortController();
  let externallyAborted = false;
  const onAbort = () => { externallyAborted = true; controller.abort(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const fragment of stream(provider, messages, controller.signal, { credential, requireComplete: true })) {
      controller.signal.throwIfAborted();
      response += fragment;
      if (response.length > maxResponseChars) {
        throw new ReflectionError(502, 'REFLECTION_OUTPUT_TOO_LARGE', '模型返回过长，请重试。');
      }
    }
  } catch (error) {
    if (error instanceof ReflectionError) throw error;
    if (externallyAborted) throw new ReflectionError(499, 'REFLECTION_ABORTED', '生成已取消。');
    throw new ReflectionError(502, 'REFLECTION_MODEL_FAILED',
      error instanceof Error ? `共学感悟生成失败：${error.message}` : '共学感悟生成失败，请重试。');
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return response;
}

function transcriptOf(input: ReflectionInput): string[] {
  const lines: string[] = [];
  let total = 0;
  for (const line of input.transcript) {
    if (total + line.length > maxTranscriptChars) break;
    lines.push(line);
    total += line.length;
  }
  return lines;
}

const systemPrompt = `你是一位坐在现场、与大家一同听课的企业家，不是主持人，不是速记员，也不是老师。
请基于「定稿字幕」和「现场关注」写下你作为共学企业家的独立思考，按以下四个维度各写一段：
insight：听完这场分享，我有什么新的认识和启发；
mindset：哪些观点触动或改变了我原有的思维方式（可以写「我原本以为……但现在……」）；
practice：联系企业经营实践，有哪些值得我重新审视的问题（用提问句，针对具体经营场景）；
nextSteps：接下来我还可以从哪些方面进一步思考和尝试（具体、可执行，不写空口号）。

硬要求：
1. 第一人称、有判断、有取舍；可以明确说哪一点对自己最有冲击，哪一点还存疑。
2. 涉及嘉宾观点、数据、案例的事实性表述必须能在定稿字幕中找到依据，不得虚构、补全或夸大。
3. 自己的推论、联想和经营反思单独表达为「我的理解 / 我会重新审视」，不要伪装成嘉宾说过的话。
4. 不复述议程、不列纲要、不写「本次分享主要讲了」「感谢嘉宾」这类套话；不引用或总结现场提问作为嘉宾观点。
5. 每个维度 60–150 字，四段合计不超过 600 字，文字适合大屏阅读。
6. 只返回 JSON 对象，字段为 {"insight":"","mindset":"","practice":"","nextSteps":"","facts":["定稿字幕中的逐字短引用"]}。facts 只放可逐字回溯的原文短句，没有就给空数组。`;

export function createEventReflectionService({ getProvider, stream, readCredential }: ReflectionDependencies) {
  async function generate(input: ReflectionInput) {
    const transcript = transcriptOf(input);
    const joined = transcript.join('');
    if (Array.from(joined).length < minTranscriptChars) {
      throw new ReflectionError(400, 'REFLECTION_INSUFFICIENT_TRANSCRIPT',
        '当前环节的定稿字幕不足，尚不足以生成有依据的共学感悟；请稍后再试或确认字幕已开启。');
    }
    const userContent = JSON.stringify({
      meetingTopic: input.meetingTopic,
      segmentTitle: input.segmentTitle,
      speaker: input.speaker,
      finalizedCaptions: transcript,
      audienceQuestions: (input.audienceQuestions ?? []).slice(0, 12),
    });
    const response = await consumeStream(stream, getProvider(),
      [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }],
      readCredential(), input.signal);
    const content = parseReflectionResponse(response, transcript);
    return {
      content,
      source: { fromMs: 0, toMs: 0, segments: transcript.length },
    };
  }

  async function clusterQuestions(questions: readonly ClusterQuestionInput[], segmentTitle: string, signal?: AbortSignal) {
    if (questions.length < 2) return [];
    const validIds = new Set(questions.map(q => q.id));
    const instructions = [
      '你是现场互动主持人助理。把语义相近的参会者提问归为同一共性主题，并提炼一句主持人可直接用来发问的共性表述。',
      '严格只使用输入中给出的 questionId，不得编造、重复或遗漏归属；每个问题最多归入一个主题。',
      '主题标题不超过 20 字，共性表述不超过 60 字，语气中性、有信息量，不替嘉宾下结论。',
      '若没有真正语义相近的问题，返回 {"clusters":[]}，不要强行凑组。',
      '只返回 JSON 对象，格式为 {"clusters":[{"title":"主题","summary":"共性表述","questionIds":["id"]}]}。',
    ].join('\n');
    const userContent = JSON.stringify({
      segmentTitle,
      questions: questions.slice(0, 120).map(q => ({ questionId: q.id, text: q.text, participantCount: q.participantCount })),
    });
    const response = await consumeStream(stream, getProvider(),
      [{ role: 'system', content: instructions }, { role: 'user', content: userContent }],
      readCredential(), signal);
    const clusters = parseClusterResponse(response, validIds);
    const counts = new Map(questions.map(q => [q.id, q.participantCount]));
    return clusters.map(cluster => ({
      ...cluster,
      participantCount: cluster.questionIds.reduce((sum, qid) => sum + (counts.get(qid) ?? 0), 0),
    }));
  }

  return { generate, clusterQuestions };
}
