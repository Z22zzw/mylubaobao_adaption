import { extname } from 'node:path';
import { qianwenBaseUrl } from '../../../contracts/model-configuration.ts';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { studentImportLimits as limits, type StudentImportSheet } from '../../../contracts/students.ts';
import { OcrImportError, sheetsFromOcrOutput } from './ocr-adapter.ts';

const legacyModel = 'qwen-vl-ocr';
const legacyEndpoint = `${qianwenBaseUrl}/chat/completions`;

// Token Plan 单 Key 用 qwen3.8-flash 的视觉理解能力（实测可识别表格）；按量 Key 保持专用 OCR 模型。
function route(apiKey: string) {
  return apiKey.startsWith('sk-sp-')
    ? { endpoint: `${aiCapabilities.vision.baseUrl}/chat/completions`, model: aiCapabilities.vision.model }
    : { endpoint: legacyEndpoint, model: legacyModel };
}
const timeoutMs = 30_000;
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const jpegEnd = Buffer.from([0xff, 0xd9]);

function jpegHasEndMarker(bytes: Buffer): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  while (bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    offset += length;
    if (marker === 0xda) return bytes.indexOf(jpegEnd, offset) !== -1;
  }
  return false;
}

/** 从模型可能带 markdown 代码块的回答里抽出一个 JSON 对象。 */
function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw failed();
  return candidate.slice(start, end + 1);
}

function failed() {
  return new OcrImportError(500, 'OCR_FAILED', '云端图片识别失败，请重试或改用表格文件。');
}
function cancelled(signal: AbortSignal) {
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    return new OcrImportError(504, 'OCR_TIMEOUT', '图片识别超时，请换用较小、清晰的图片后重试。');
  }
  return new OcrImportError(499, 'OCR_CANCELLED', '图片识别已取消。');
}

/**
 * 云端沙箱（Linux，无 Swift Vision）的名单图片 OCR。
 * 用千问视觉模型 qwen-vl-ocr 识别表格，输出与本机适配器一致的 StudentImportSheet[]。
 */
export function createCloudStudentOcr(apiKey: string) {
  const shutdown = new AbortController();
  let active: Promise<StudentImportSheet[]> | undefined;

  async function recognizeImage(fileName: string, bytes: Buffer, signal: AbortSignal): Promise<StudentImportSheet[]> {
    if (bytes.length > limits.fileBytes) {
      throw new OcrImportError(413, 'OCR_IMAGE_TOO_LARGE', '图片文件不能超过 10 MB。');
    }
    const extension = extname(fileName).toLowerCase();
    if (!bytes.length || !['.png', '.jpg', '.jpeg'].includes(extension)) {
      throw new OcrImportError(400, 'OCR_INVALID_IMAGE', '请选择有内容的 PNG 或 JPEG 图片。');
    }
    const png = extension === '.png';
    if (png ? !bytes.subarray(-pngEnd.length).equals(pngEnd) : !jpegHasEndMarker(bytes)) {
      throw new OcrImportError(400, 'OCR_INVALID_IMAGE', '图片无法读取，请选择与文件扩展名一致的完整 PNG 或 JPEG 图片。');
    }
    const dataUrl = `data:${png ? 'image/png' : 'image/jpeg'};base64,${bytes.toString('base64')}`;
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, shutdown.signal, timeout]);
    const { endpoint, model } = route(apiKey);
    const body = JSON.stringify({
      model,
      stream: false,
      messages: [
        {
          role: 'system',
          content: '你是表格 OCR 助手。把图片里的表格识别为 JSON，只输出一个 JSON 对象，不要解释、不要代码块。格式：{"status":"ok","tables":[[["表头1","表头2"],["值1","值2"]]]}。tables 是三维数组：每张表是二维数组，每行是字符串数组，第一行是表头。没有识别到表格则输出 {"status":"noTable"}。',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '识别图中的名单表格，按系统要求输出 JSON。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    });
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body,
        signal: requestSignal,
      });
    } catch {
      if (requestSignal.aborted) throw cancelled(requestSignal);
      throw failed();
    }
    if (!response.ok) throw failed();
    let payload: { choices?: { message?: { content?: string } }[] };
    try {
      payload = await response.json() as typeof payload;
    } catch {
      throw failed();
    }
    if (requestSignal.aborted) throw cancelled(requestSignal);
    const answer = payload.choices?.[0]?.message?.content?.trim();
    if (!answer) throw failed();
    let json: string;
    try {
      json = extractJson(answer);
    } catch {
      throw new OcrImportError(422, 'OCR_NO_TABLE', '图片中没有识别到可预览的名单表格，请换一张表头和内容清楚的图片，或上传表格文件。');
    }
    // 模型可能省略 status；统一补上以复用本机的结果解析器。
    let normalized: string;
    try {
      const parsed = JSON.parse(json) as { status?: string; tables?: unknown };
      normalized = JSON.stringify({ status: parsed.status ?? 'ok', tables: parsed.tables });
    } catch {
      throw failed();
    }
    return sheetsFromOcrOutput(normalized);
  }

  async function recognize(fileName: string, bytes: Buffer, signal?: AbortSignal): Promise<StudentImportSheet[]> {
    const requestSignal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    if (requestSignal.aborted) throw cancelled(requestSignal);
    if (active) throw new OcrImportError(503, 'OCR_BUSY', '正在识别另一张图片，请稍后重试。');
    active = recognizeImage(fileName, bytes, requestSignal);
    try {
      return await active;
    } finally {
      active = undefined;
    }
  }

  function close(): Promise<void> {
    shutdown.abort();
    return active?.catch(() => undefined).then(() => {}) ?? Promise.resolve();
  }

  return { recognize, close };
}
