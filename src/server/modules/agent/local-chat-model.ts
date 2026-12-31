import type { IncomingMessage } from 'node:http';
import { qianwenBaseUrl, qianwenCredentialRef, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import { openLocalModelResponse, openQianwenChatResponse } from '../settings/local-model-http.ts';
import {
  isProviderLoopback, isProviderModelId, parseProviderModelRequest, resolveProviderCredential,
} from '../settings/provider-input.ts';

type ChatContent = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ModelChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContent[];
}

export class ChatModelError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const timeoutMs = 180_000;
const maxRequestBytes = 8 * 1024 * 1024;
const maxResponseBytes = 4 * 1024 * 1024;
const maxEventCharacters = 256 * 1024;
const maxOutputCharacters = 64 * 1024;
const maxOutputTokens = 1024;

function localChatEndpoint(provider: ProviderConfiguration) {
  if (!provider.capabilities.includes('chat')) {
    throw new ChatModelError(400, 'CHAT_MODEL_CHAT_REQUIRED', '请选择已声明聊天能力的模型。');
  }
  if (!isProviderModelId(provider.modelId)) {
    throw new ChatModelError(400, 'CHAT_MODEL_CONFIGURATION', '请检查模型 ID。');
  }
  if (/(?:-cloud|:cloud)(?:$|[:/])/i.test(provider.modelId) || /^ollama\.com\//i.test(provider.modelId)) {
    throw new ChatModelError(400, 'CHAT_MODEL_CLOUD_ID', '请选择已下载到本机的模型。本轮仅使用本机推理。');
  }

  const { protocol, baseUrl, credentialRef } = provider;
  let url: URL;
  try {
    url = new URL(parseProviderModelRequest({ protocol, baseUrl, credentialRef }).baseUrl);
  } catch {
    throw new ChatModelError(400, 'CHAT_MODEL_CONFIGURATION', '请检查模型的协议、地址和凭据引用。');
  }
  if (!isProviderLoopback(url.hostname)) {
    throw new ChatModelError(400, 'CHAT_MODEL_LOCAL_ONLY', '请选择使用本机回环地址的模型。');
  }
  const credential = resolveProviderCredential(credentialRef);
  if (credentialRef && !credential) {
    throw new ChatModelError(400, 'CHAT_MODEL_CREDENTIAL', '未找到有效的服务端凭据，请检查模型配置。');
  }
  return { url, credential };
}

export function validateLocalChatProvider(provider: ProviderConfiguration): void {
  localChatEndpoint(provider);
}

export function validateQianwenChatProvider(
  provider: ProviderConfiguration, credential: string | undefined,
): asserts credential is string {
  if (provider.protocol !== 'openai-compatible' || provider.baseUrl !== qianwenBaseUrl ||
      provider.credentialRef !== qianwenCredentialRef || !isProviderModelId(provider.modelId)) {
    throw new ChatModelError(400, 'CHAT_MODEL_CONFIGURATION', '请检查千问模型的接口地址、凭据和模型 ID。');
  }
  if (!provider.capabilities.includes('chat')) {
    throw new ChatModelError(400, 'CHAT_MODEL_CHAT_REQUIRED', '请选择已声明聊天能力的模型。');
  }
  if (!credential || !/^[!-~]{1,4096}$/.test(credential)) {
    throw new ChatModelError(400, 'CHAT_MODEL_CREDENTIAL', '请在设置中保存千问通用 API Key。');
  }
}

function validateVision(provider: ProviderConfiguration, messages: ModelChatMessage[]) {
  for (const { content } of messages) {
    if (typeof content === 'string') continue;
    for (const part of content) {
      if (part.type !== 'image_url') continue;
      if (!provider.capabilities.includes('vision')) {
        throw new ChatModelError(400, 'CHAT_MODEL_VISION_REQUIRED', '对话含图片，请选择已声明视觉能力的模型。');
      }
      if (!/^data:image\/(?:png|jpeg);base64,/.test(part.image_url.url)) {
        throw new ChatModelError(400, 'CHAT_MODEL_IMAGE_SOURCE', '请选择本机 PNG 或 JPEG 图片。');
      }
    }
  }
}

function invalidResponse(service: string) {
  return new ChatModelError(502, 'CHAT_MODEL_INVALID_RESPONSE', `${service}返回的流式回复格式无效，请检查模型服务。`);
}

function oversizedResponse(service: string) {
  return new ChatModelError(502, 'CHAT_MODEL_TOO_LARGE', `${service}回复超出大小限制，请缩短提问或重试。`);
}

type QianwenErrorDetail = { code: string; type: string; message: string };

function parseQianwenError(text: string): QianwenErrorDetail | null {
  try {
    const value: unknown = JSON.parse(text);
    const detail = isObject(value) && isObject(value.error) ? value.error : value;
    if (!isObject(detail)) return null;
    return {
      code: typeof detail.code === 'string' ? detail.code : '',
      type: typeof detail.type === 'string' ? detail.type : '',
      message: typeof detail.message === 'string' ? detail.message : '',
    };
  } catch {
    return null;
  }
}

// 上游 400/401 的 JSON 错误体里才有真实原因（如 Arrearage 欠费、invalid_api_key），
// 只对 JSON 响应读取且限量限时，流式响应与其它状态不受影响。
async function readQianwenError(response: IncomingMessage): Promise<QianwenErrorDetail | null> {
  const contentType = (response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json' && !contentType.endsWith('+json')) return null;
  const timer = setTimeout(() => response.destroy(new Error('timeout')), 1_200);
  timer.unref();
  let text = '';
  try {
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk)) return null;
      if (Buffer.byteLength(text) + chunk.length > 16_384) break;
      text += chunk.toString('utf8');
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return parseQianwenError(text);
}

function qianwenErrorFromDetail(detail: QianwenErrorDetail): ChatModelError | null {
  const code = detail.code.toLowerCase();
  const type = detail.type.toLowerCase();
  const message = detail.message.toLowerCase();
  if (code === 'arrearage' || type === 'arrearage' || code === 'insufficient_quota' || type === 'insufficient_quota' ||
      message.includes('overdue-payment') || message.includes('account is in good standing') || message.includes('欠费')) {
    return new ChatModelError(502, 'CHAT_MODEL_ARREARAGE', '千问账户已欠费或额度不足，请充值或更换可用的 API Key 后重试。');
  }
  if (code === 'invalid_api_key' || message.includes('invalid api-key') || message.includes('invalid api key')) {
    return new ChatModelError(502, 'CHAT_MODEL_AUTH', '千问拒绝了该 API Key（Key 无效或无权限），请检查或更换有效的 Key。');
  }
  return null;
}

async function validateResponse(response: IncomingMessage, service: string) {
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    const message = service === '千问' ? '千问接口要求重定向，请检查连接后重试。' : '模型服务要求重定向，请填写本机服务的直接地址。';
    throw new ChatModelError(502, 'CHAT_MODEL_REDIRECT', message);
  }
  if (service === '千问' && status !== 200) {
    const detail = await readQianwenError(response);
    const mapped = detail && qianwenErrorFromDetail(detail);
    if (mapped) throw mapped;
  }
  if (status === 401 || status === 403) {
    const message = service === '千问' ? '千问拒绝访问，请检查通用 API Key、模型权限和剩余额度。' : '本机模型服务拒绝访问，请检查凭据或权限。';
    throw new ChatModelError(502, 'CHAT_MODEL_AUTH', message);
  }
  if (service === '千问' && status === 429) {
    throw new ChatModelError(502, 'CHAT_MODEL_RATE_LIMIT', '千问调用达到限制，请检查剩余额度或稍后重试。');
  }
  if (status === 404 || status === 405) {
    throw new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', `${service}或聊天接口不可用，请检查地址和模型 ID。`);
  }
  if (status !== 200) {
    throw new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', `${service}服务暂时无法回复，请检查服务后重试。`);
  }
  const contentType = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'text/event-stream') throw invalidResponse(service);
  if (Number(response.headers['content-length']) > maxResponseBytes) throw oversizedResponse(service);
}

async function* sseEvents(response: IncomingMessage, service: string): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remainder = '';
  let skipLineFeed = false;
  let eventData: string[] = [];
  let eventSize = 0;
  let receivedBytes = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw invalidResponse(service);
    receivedBytes += chunk.length;
    if (receivedBytes > maxResponseBytes) throw oversizedResponse(service);
    let text: string;
    try {
      text = decoder.decode(chunk, { stream: true });
    } catch {
      throw invalidResponse(service);
    }
    if (!text) continue;
    if (skipLineFeed && text.startsWith('\n')) text = text.slice(1);
    skipLineFeed = false;
    const buffer = remainder + text;
    const lineEnd = /[\r\n]/g;
    let start = 0;
    for (let match = lineEnd.exec(buffer); match; match = lineEnd.exec(buffer)) {
      const line = buffer.slice(start, match.index);
      start = lineEnd.lastIndex;
      if (match[0] === '\r') {
        if (buffer[start] === '\n') lineEnd.lastIndex = ++start;
        else if (start === buffer.length) skipLineFeed = true;
      }
      if (line.length > maxEventCharacters) throw oversizedResponse(service);
      if (line === '') {
        if (eventData.length) yield eventData.join('\n');
        eventData = [];
        eventSize = 0;
      } else if (line === 'data' || line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '');
        eventSize += data.length + 1;
        if (eventSize > maxEventCharacters) throw oversizedResponse(service);
        eventData.push(data);
      }
    }
    remainder = buffer.slice(start);
    if (remainder.length + eventSize > maxEventCharacters) throw oversizedResponse(service);
  }
  try {
    decoder.decode();
  } catch {
    throw invalidResponse(service);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function chatFrame(event: string, service: string): { delta: string; finish: 'stop' | 'length' | null } {
  if (event.trim() === '[DONE]') return { delta: '', finish: 'stop' };
  let frame: unknown;
  try {
    frame = JSON.parse(event);
  } catch {
    throw invalidResponse(service);
  }
  if (!isObject(frame) || frame.error != null || !Array.isArray(frame.choices)) throw invalidResponse(service);
  if (frame.choices.length === 0) return { delta: '', finish: null };
  const choice: unknown = frame.choices[0];
  if (frame.choices.length !== 1 || !isObject(choice)) throw invalidResponse(service);
  const { delta, finish_reason: finish } = choice;
  if (delta != null && !isObject(delta)) throw invalidResponse(service);
  const toolCalls = delta?.tool_calls;
  const hasToolCalls = Array.isArray(toolCalls) ? toolCalls.length > 0 : toolCalls != null;
  if ((finish != null && finish !== 'stop' && finish !== 'length') || hasToolCalls || delta?.function_call != null) {
    throw new ChatModelError(502, 'CHAT_MODEL_UNSUPPORTED', '模型返回了当前对话不支持的操作。');
  }
  const content = delta?.content;
  if (content != null && typeof content !== 'string') throw invalidResponse(service);
  return { delta: content ?? '', finish: finish ?? null };
}

function redactCredential(credential: string | undefined) {
  let pending = '';
  return (delta: string, done: boolean) => {
    if (!credential) return delta;
    pending = (pending + delta).replaceAll(credential, '［凭据已隐藏］');
    // Hold a suffix that could become the start of a reflected credential in the next frame.
    let hold = done ? 0 : Math.min(credential.length - 1, pending.length);
    while (hold && !credential.startsWith(pending.slice(-hold))) hold--;
    const safe = pending.slice(0, pending.length - hold);
    pending = pending.slice(safe.length);
    return safe;
  };
}

export async function* streamLocalChat(
  provider: ProviderConfiguration, messages: ModelChatMessage[], signal: AbortSignal,
  { requireComplete = false }: { requireComplete?: boolean } = {},
): AsyncGenerator<string> {
  const { url, credential } = localChatEndpoint(provider);
  validateVision(provider, messages);
  const defaultOllamaApi = url.protocol === 'http:' && url.port === '11434' && url.pathname === '/v1';
  // Ollama thinking models can use the entire output budget before yielding visible text.
  yield* streamChat(provider.modelId, messages, signal, {
    credential, service: '本机模型', requireComplete,
    parameters: defaultOllamaApi ? { reasoning_effort: 'none' } : {},
    openResponse: (body, requestSignal) => openLocalModelResponse(url, 'chat/completions', { body, credential, signal: requestSignal }),
  });
}

export async function* streamQianwenChat(
  provider: ProviderConfiguration, messages: ModelChatMessage[], signal: AbortSignal,
  { credential, requireComplete = false, maxTokens }: { credential: string | undefined; requireComplete?: boolean; maxTokens?: number },
): AsyncGenerator<string> {
  validateQianwenChatProvider(provider, credential);
  if (messages.some(({ content }) => typeof content !== 'string')) {
    throw new ChatModelError(400, 'CHAT_MODEL_QIANWEN_TEXT_ONLY', '千问对话目前仅支持文字，请移除附件。');
  }
  yield* streamChat(provider.modelId, messages, signal, {
    credential, service: '千问', requireComplete, parameters: { enable_thinking: false },
    ...(maxTokens ? { maxTokens } : {}),
    openResponse: (body, requestSignal) => openQianwenChatResponse({ body, credential, signal: requestSignal }),
  });
}

async function* streamChat(model: string, messages: ModelChatMessage[], signal: AbortSignal, {
  credential, service, requireComplete, parameters, maxTokens, openResponse,
}: {
  credential?: string;
  service: '本机模型' | '千问';
  requireComplete: boolean;
  parameters: Record<string, boolean | string>;
  maxTokens?: number;
  openResponse: (body: string, signal: AbortSignal) => Promise<IncomingMessage>;
}): AsyncGenerator<string> {
  const body = JSON.stringify({ model, messages, stream: true, max_tokens: maxTokens ?? maxOutputTokens, ...parameters });
  if (Buffer.byteLength(body) > maxRequestBytes) {
    throw new ChatModelError(400, 'CHAT_MODEL_REQUEST_TOO_LARGE', '模型请求超出大小限制，请减少附件或新建对话。');
  }

  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = AbortSignal.any([signal, timeout]);
  const redact = redactCredential(credential);
  let response: IncomingMessage | undefined;
  let outputCharacters = 0;
  let hasText = false;
  try {
    requestSignal.throwIfAborted();
    response = await openResponse(body, requestSignal);
    await validateResponse(response, service);
    for await (const event of sseEvents(response, service)) {
      requestSignal.throwIfAborted();
      if (!event.trim()) continue;
      const { delta, finish } = chatFrame(event, service);
      outputCharacters += delta.length;
      if (outputCharacters > maxOutputCharacters) throw oversizedResponse(service);
      const safe = redact(delta, finish !== null);
      hasText ||= safe.trim().length > 0;
      if (safe) yield safe;
      if (finish) {
        requestSignal.throwIfAborted();
        if (requireComplete && finish === 'length') {
          throw new ChatModelError(502, 'CHAT_MODEL_OUTPUT_LIMIT', `${service}的回复达到输出上限。请重试或更换模型。`);
        }
        if (!hasText) throw new ChatModelError(502, 'CHAT_MODEL_EMPTY', '模型未生成可显示的回复，请调整提问或模型。');
        return;
      }
    }
    throw new ChatModelError(502, 'CHAT_MODEL_TRUNCATED', `${service}连接提前结束，请重试。`);
  } catch (error) {
    if (signal.aborted) throw new ChatModelError(499, 'CHAT_MODEL_CANCELLED', '已停止生成。');
    if (timeout.aborted) throw new ChatModelError(504, 'CHAT_MODEL_TIMEOUT', `${service}回复超时，请缩短提问或检查服务。`);
    if (error instanceof ChatModelError) throw error;
    if (response) throw new ChatModelError(502, 'CHAT_MODEL_TRUNCATED', `${service}连接提前结束，请重试。`);
    throw new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', `无法连接${service}，请检查地址和服务状态。`);
  } finally {
    response?.destroy();
  }
}
