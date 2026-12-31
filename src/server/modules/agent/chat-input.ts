import { createHash } from 'node:crypto';
import { chatLimits, type ChatAttachmentMime } from '../../../contracts/chat.ts';
import { jpegDimensions, validateAsset } from '../assets/asset-formats.ts';

export class ChatInputError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ChatInputError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isChatId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function exactFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function invalid(message: string, status = 400): never {
  throw new ChatInputError(status, 'INVALID_CHAT_INPUT', message);
}

function checkImage(bytes: Buffer, mime: 'image/png' | 'image/jpeg') {
  const dimensions = mime === 'image/png'
    ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : jpegDimensions(bytes);
  if (!dimensions || dimensions.width > chatLimits.imageSide || dimensions.height > chatLimits.imageSide ||
      dimensions.width * dimensions.height > chatLimits.imagePixels) {
    invalid('图片最长边须在 4096 像素以内，且总像素不超过 800 万。', 413);
  }
}

function decodeAttachment(value: unknown): { name: string; mime: ChatAttachmentMime; size: number; bytes: Buffer } {
  if (!exactFields(value, ['name', 'mime', 'data']) ||
      typeof value.name !== 'string' || value.name.length > 255 || typeof value.mime !== 'string' ||
      typeof value.data !== 'string' || Buffer.from(value.name).toString() !== value.name) {
    invalid('附件格式无效，请重新选择文件。');
  }
  if (value.data.length > Math.ceil(chatLimits.imageBytes / 3) * 4) {
    invalid('单张图片不能超过 2 MiB，TXT 不能超过 64 KiB。', 413);
  }
  const bytes = Buffer.from(value.data, 'base64');
  if (bytes.toString('base64') !== value.data) invalid('附件内容无效，请重新选择文件。');
  const file = validateAsset(encodeURIComponent(value.name), value.mime, bytes);
  if ('error' in file) invalid(file.error, file.status);
  if (file.mime !== 'text/plain' && file.mime !== 'image/png' && file.mime !== 'image/jpeg') {
    invalid('只支持 UTF-8 TXT、PNG 和 JPEG 附件。', 415);
  }
  if (bytes.length > (file.mime === 'text/plain' ? chatLimits.textBytes : chatLimits.imageBytes)) {
    invalid('单张图片不能超过 2 MiB，TXT 不能超过 64 KiB。', 413);
  }
  if (file.mime !== 'text/plain') checkImage(bytes, file.mime);
  return { name: file.name, mime: file.mime, size: bytes.length, bytes };
}

export function parseChatSend(value: unknown) {
  if (!exactFields(value, ['requestId', 'providerId', 'providerRevision', 'prompt', 'attachments'])) {
    invalid('发送请求格式无效，请重试。');
  }
  const { requestId, providerId, providerRevision } = value;
  if (!isChatId(requestId) || !isChatId(providerId) || typeof providerRevision !== 'number' ||
      !Number.isSafeInteger(providerRevision) || providerRevision < 1) {
    invalid('请选择有效的模型配置后重试。');
  }
  const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
  if (!prompt || prompt.length > chatLimits.promptLength || Buffer.from(prompt).toString() !== prompt || prompt.includes('\0')) {
    invalid('请输入 1 到 12,000 字符的对话内容。');
  }
  if (!Array.isArray(value.attachments) || value.attachments.length > chatLimits.attachmentCount) {
    invalid('每条消息最多添加 3 份附件。');
  }
  const attachments = value.attachments.map(decodeAttachment);
  if (attachments.reduce((total, attachment) => total + attachment.size, 0) > chatLimits.attachmentBytes) {
    invalid('每条消息的附件总大小不能超过 4 MiB。', 413);
  }
  const inputs = attachments.map(({ name, mime, bytes }) => [name, mime, createHash('sha256').update(bytes).digest('hex')]);
  const fingerprint = createHash('sha256').update(JSON.stringify([providerId, providerRevision, prompt, inputs])).digest('hex');
  return { requestId, providerId, providerRevision, prompt, attachments, fingerprint };
}
