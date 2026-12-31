import { spawn } from 'node:child_process';
import { mkdtemp, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maxAssetBytes } from '../../../contracts/assets.ts';

const source = fileURLToPath(new URL('./render-pdf.swift', import.meta.url));
const sandbox = '(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)';
const buildTimeoutMs = 32_000;
const renderTimeoutMs = 8_000;
const maxRenderers = 2;
const maxSide = 1_440;
const maxPngBytes = 9 * 1024 * 1024;
const pngStart = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

type Preview = { png: Buffer; pageCount: number };
type Render = {
  controller: AbortController;
  files: Set<{ file: FileHandle }>;
  job: Promise<Preview>;
};

export class PdfPreviewError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'PdfPreviewError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function unavailable() {
  return new PdfPreviewError(503, 'PDF_PREVIEW_UNAVAILABLE', '本机 PDF 预览不可用，请检查 macOS 和 Swift 工具链。');
}

function fileTooLarge() {
  return new PdfPreviewError(413, 'PDF_PREVIEW_FILE_TOO_LARGE', 'PDF 文件超出预览大小限制。');
}

function failed() {
  return new PdfPreviewError(422, 'PDF_PREVIEW_FAILED', '无法生成 PDF 页面预览，请检查文件是否完整。');
}

function nativeFailure(code: number | null) {
  switch (code) {
    case 2: return fileTooLarge();
    case 3: return new PdfPreviewError(422, 'PDF_PREVIEW_INVALID', '无法读取 PDF，请重新上传完整文件。');
    case 4: return new PdfPreviewError(422, 'PDF_PREVIEW_ENCRYPTED', '此 PDF 已加密，请上传未加密的副本。');
    case 5: return new PdfPreviewError(404, 'PDF_PREVIEW_PAGE_NOT_FOUND', '该 PDF 页码不存在。');
    case 6: return failed();
    default: return unavailable();
  }
}

function runProcess(command: string, args: string[], signal: AbortSignal, descriptor?: number): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: [descriptor ?? 'ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: unknown;
    const stop = (error: unknown) => {
      failure ??= error;
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The child may have exited. */ }
      }
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxPngBytes + 4) chunks.push(chunk);
      else stop(failed());
    });
    child.stdout?.once('error', stop);
    child.once('error', () => { failure ??= unavailable(); });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(descriptor === undefined ? unavailable() : nativeFailure(code));
      else resolve(Buffer.concat(chunks, size));
    });
  });
}

function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

function readPreview(output: Buffer, page: number): Preview {
  const png = output.subarray(4);
  if (png.length < 45 || !png.subarray(0, 8).equals(pngStart) ||
      png.toString('ascii', 12, 16) !== 'IHDR' || !png.subarray(-12).equals(pngEnd)) throw failed();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const pageCount = output.readUInt32BE(0);
  if (pageCount < page || width === 0 || height === 0 || width > maxSide || height > maxSide) throw failed();
  return { png, pageCount };
}

export function createPdfPreview() {
  const shutdown = new AbortController();
  const renders = new Set<Promise<Preview>>();
  const pages = new Map<string, Render>();
  let directory: string | undefined;
  let compiled: Promise<string> | undefined;
  let closing: Promise<void> | undefined;

  async function build(): Promise<string> {
    if (process.platform !== 'darwin') throw unavailable();
    const timeout = new PdfPreviewError(503, 'PDF_PREVIEW_BUILD_TIMEOUT', '准备本机 PDF 预览超时，请重试。');
    const deadline = AbortSignal.timeout(buildTimeoutMs);
    const signal = AbortSignal.any([shutdown.signal, deadline]);
    let temporary: string | undefined;
    try {
      await runProcess('/usr/bin/xcode-select', ['--print-path'], signal);
      temporary = await mkdtemp(join(tmpdir(), 'mylubaobao-pdf-preview-'));
      const executable = join(temporary, 'render-pdf');
      await runProcess('/usr/bin/xcrun', [
        '--sdk', 'macosx', 'swiftc', '-swift-version', '6', '-O',
        '-module-cache-path', join(temporary, 'module-cache'), source, '-o', executable,
      ], signal);
      directory = temporary;
      return executable;
    } catch {
      if (temporary) await rm(temporary, { recursive: true, force: true });
      shutdown.signal.throwIfAborted();
      if (deadline.aborted) throw timeout;
      throw unavailable();
    }
  }

  async function rasterize(page: number, signal: AbortSignal, files: Render['files']): Promise<Preview> {
    signal.throwIfAborted();
    compiled ??= build().catch(error => { compiled = undefined; throw error; });
    const executable = await untilAbort(compiled, signal);
    const deadline = AbortSignal.timeout(renderTimeoutMs);
    try {
      signal.throwIfAborted();
      const input = files.values().next().value;
      if (!input || input.file.fd < 0) throw failed();
      const output = await runProcess('/usr/bin/sandbox-exec', ['-p', sandbox, executable,
        String(page), String(maxSide), String(maxAssetBytes)], AbortSignal.any([signal, deadline]), input.file.fd);
      return readPreview(output, page);
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new PdfPreviewError(503, 'PDF_PREVIEW_TIMEOUT', '生成 PDF 页面预览超时，请重试。');
      if (error instanceof PdfPreviewError) throw error;
      throw failed();
    }
  }

  async function render(file: FileHandle, page: number, signal: AbortSignal): Promise<Preview> {
    const request = AbortSignal.any([signal, shutdown.signal]);
    request.throwIfAborted();
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new PdfPreviewError(400, 'INVALID_PAGE', 'PDF 页码必须是大于零的整数。');
    }
    const stats = await file.stat({ bigint: true }).catch(() => { throw failed(); });
    request.throwIfAborted();
    if (!stats.isFile() || stats.size === 0n) throw failed();
    if (stats.size > maxAssetBytes) throw fileTooLarge();
    const key = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs, page].join(':');
    const input = { file };
    let shared = pages.get(key);
    if (shared) {
      shared.files.add(input);
    } else {
      if (renders.size >= maxRenderers) {
        throw new PdfPreviewError(503, 'PDF_PREVIEW_BUSY', 'PDF 预览正在处理其他请求，请稍后重试。');
      }
      const controller = new AbortController();
      const files = new Set([input]);
      // Choose an attached subscriber's descriptor once compilation is ready.
      const job = rasterize(page, controller.signal, files);
      shared = { controller, files, job };
      pages.set(key, shared);
      renders.add(job);
      const finished = () => {
        renders.delete(job);
        if (pages.get(key)?.job === job) pages.delete(key);
      };
      void job.then(finished, finished);
    }
    try {
      const preview = await untilAbort(shared.job, request);
      request.throwIfAborted();
      return preview;
    } finally {
      shared.files.delete(input);
      if (!shared.files.size && pages.get(key) === shared) {
        pages.delete(key);
        shared.controller.abort(request.reason);
      }
    }
  }

  function close(): Promise<void> {
    shutdown.abort();
    closing ??= (async () => {
      await Promise.allSettled([compiled, ...renders]);
      if (directory) await rm(directory, { recursive: true, force: true });
    })();
    return closing;
  }

  return { render, close };
}
