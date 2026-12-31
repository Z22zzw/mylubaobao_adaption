import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { studentImportLimits as limits, type StudentImportSheet } from '../../../contracts/students.ts';

const source = fileURLToPath(new URL('./student-ocr.swift', import.meta.url));
const imageSide = 8_192;
const imagePixels = 16_000_000;
const buildTimeoutMs = 32_000;
const recognitionTimeoutMs = 20_000;
const outputBytes = limits.decodedBytes * 2 + limits.cells * 6;
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex'); // Empty IEND chunk and CRC.
const jpegEnd = Buffer.from([0xff, 0xd9]);

export class OcrImportError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'OcrImportError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function cancelled(signal: AbortSignal): OcrImportError {
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    return new OcrImportError(504, 'OCR_TIMEOUT', '图片识别超时，请换用较小、清晰的图片后重试。');
  }
  return new OcrImportError(499, 'OCR_CANCELLED', '图片识别已取消。');
}

function resultTooLarge() {
  return new OcrImportError(413, 'OCR_RESULT_TOO_LARGE', '识别的表格内容超过导入上限，请裁剪成较小的表格图片。');
}

function failed() {
  return new OcrImportError(500, 'OCR_FAILED', '本机图片识别失败，请重试或改用表格文件。');
}

function jpegHasEndMarker(bytes: Buffer): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  // Skip header segments, including any embedded EXIF thumbnail with its own end marker.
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

function runProcess(command: string, args: string[], signal: AbortSignal, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(cancelled(signal));
      return;
    }
    // The Swift compiler can start subprocesses. Stop the group on timeout or cancellation.
    const child = spawn(command, args, { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process may have already exited. */ }
      }
    };
    const onAbort = () => stop(cancelled(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= outputBytes) chunks.push(chunk);
      else stop(resultTooLarge());
    });
    child.stdout.on('error', stop);
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') stop(error);
    });
    child.on('error', (error) => { failure ??= error; });
    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (failure) reject(failure);
      else if (code !== 0) reject(failed());
      else resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(input);
  });
}

export function sheetsFromOcrOutput(output: Buffer | string): StudentImportSheet[] {
  let result: { status: string; tables?: string[][][] };
  try {
    result = typeof output === 'string' ? JSON.parse(output) : JSON.parse(output.toString('utf8'));
  } catch {
    throw failed();
  }

  switch (result?.status) {
    case 'invalidImage':
      throw new OcrImportError(400, 'OCR_INVALID_IMAGE', '图片无法读取，请选择与文件扩展名一致的完整 PNG 或 JPEG 图片。');
    case 'imageTooLarge':
      throw new OcrImportError(413, 'OCR_IMAGE_TOO_LARGE', '图片最长边不能超过 8192 像素，总像素不能超过 1600 万。');
    case 'noText':
      throw new OcrImportError(422, 'OCR_NO_TEXT', '图片中没有识别到文字，请换一张清晰的名单图片。');
    case 'noTable':
      throw new OcrImportError(422, 'OCR_NO_TABLE', '没有识别到可预览的名单表格，请换一张表头和内容清楚的图片，或上传表格文件。');
    case 'resultTooLarge':
      throw resultTooLarge();
    case 'ok':
      break;
    default:
      throw failed();
  }
  if (!result.tables?.length) throw failed();
  let decodedBytes = 0;
  return result.tables.map((table, index) => {
    const columns = table[0].map((_, column) => ({ id: `c${column + 1}`, label: `列 ${column + 1}` }));
    decodedBytes += columns.reduce((sum, { label }) => sum + Buffer.byteLength(label), 0);
    for (const row of table) {
      decodedBytes += row.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
      if (decodedBytes > limits.decodedBytes) throw resultTooLarge();
    }
    return {
      id: `table-${index + 1}`,
      name: `识别表 ${index + 1}`,
      kind: 'image',
      columns,
      rows: table.map((values, row) => ({ number: row + 1, values })),
    };
  });
}

export function createStudentOcr() {
  const shutdown = new AbortController();
  let directory: string | undefined;
  let executable: string | undefined;
  let active: Promise<StudentImportSheet[]> | undefined;
  let closing: Promise<void> | undefined;

  async function build(signal: AbortSignal): Promise<string> {
    // Darwin 25 is the kernel version shipped with macOS 26.
    if (process.platform !== 'darwin' || Number(release().split('.')[0]) < 25) {
      throw new OcrImportError(503, 'OCR_UNAVAILABLE', '本机图片识别需要 macOS 26 或更新版本，可改用表格文件导入。');
    }
    const buildSignal = AbortSignal.any([signal, AbortSignal.timeout(buildTimeoutMs)]);
    let temporary: string | undefined;
    try {
      // Check before invoking xcrun so a host without developer tools receives an actionable error.
      await runProcess('/usr/bin/xcode-select', ['--print-path'], buildSignal);
      temporary = await mkdtemp(join(tmpdir(), 'mylubaobao-student-ocr-'));
      const target = join(temporary, 'student-ocr');
      await runProcess('/usr/bin/xcrun', [
        '--sdk', 'macosx', 'swiftc', '-parse-as-library', '-O',
        '-module-cache-path', join(temporary, 'module-cache'), source, '-o', target,
      ], buildSignal);
      directory = temporary;
      return target;
    } catch {
      if (temporary) await rm(temporary, { recursive: true, force: true });
      if (signal.aborted) throw cancelled(signal);
      if (buildSignal.aborted) {
        throw new OcrImportError(504, 'OCR_TIMEOUT', '准备本机图片识别工具超时，请重试或改用表格文件。');
      }
      throw new OcrImportError(503, 'OCR_UNAVAILABLE', '本机 Swift 工具链或 macOS SDK 不可用，请检查是否已配置支持 macOS 26 的开发工具，或改用表格文件。');
    }
  }

  async function recognizeImage(fileName: string, bytes: Buffer, signal: AbortSignal): Promise<StudentImportSheet[]> {
    if (signal.aborted) throw cancelled(signal);
    if (bytes.length > limits.fileBytes) {
      throw new OcrImportError(413, 'OCR_IMAGE_TOO_LARGE', '图片文件不能超过 10 MB。');
    }
    const extension = extname(fileName).toLowerCase();
    if (!bytes.length || !['.png', '.jpg', '.jpeg'].includes(extension)) {
      throw new OcrImportError(400, 'OCR_INVALID_IMAGE', '请选择有内容的 PNG 或 JPEG 图片。');
    }
    const png = extension === '.png';
    // ImageIO can decode a partial image even when its status reports completion.
    if (png ? !bytes.subarray(-pngEnd.length).equals(pngEnd) : !jpegHasEndMarker(bytes)) {
      throw new OcrImportError(400, 'OCR_INVALID_IMAGE', '图片无法读取，请选择与文件扩展名一致的完整 PNG 或 JPEG 图片。');
    }
    const imageType = png ? 'public.png' : 'public.jpeg';
    executable ??= await build(signal);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(recognitionTimeoutMs)]);
    let output: Buffer;
    try {
      output = await runProcess(executable, [JSON.stringify({ ...limits, imageType, imageSide, imagePixels })], requestSignal, bytes);
    } catch (error) {
      if (error instanceof OcrImportError) throw error;
      throw failed();
    }
    if (requestSignal.aborted) throw cancelled(requestSignal);
    return sheetsFromOcrOutput(output);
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
    closing ??= (async () => {
      await active?.catch(() => undefined);
      if (directory) await rm(directory, { recursive: true, force: true });
    })();
    return closing;
  }

  return { recognize, close };
}
