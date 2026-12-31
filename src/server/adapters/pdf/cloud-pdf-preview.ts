import type { FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { maxAssetBytes } from '../../../contracts/assets.ts';
import { PdfPreviewError } from './pdf-preview.ts';

type Preview = { png: Buffer; pageCount: number };
type PdfDocument = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>;
// pdfjs 6.x 类型声明缺 destroy，以运行时 API 为准。
type DisposableDocument = PdfDocument & { destroy(): Promise<void> };
type DocumentEntry = { doc: DisposableDocument; pageCount: number };

const maxSide = 1_440;
const renderScale = 1.6;
const maxCachedDocuments = 2;

const require = createRequire(import.meta.url);
const workerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
const standardFontDataUrl = pathToFileURL(require.resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf')).href
  .replace(/LiberationSans-Regular\.ttf$/, '');

function failed() {
  return new PdfPreviewError(422, 'PDF_PREVIEW_FAILED', '无法生成 PDF 页面预览，请检查文件是否完整。');
}
function fileTooLarge() {
  return new PdfPreviewError(413, 'PDF_PREVIEW_FILE_TOO_LARGE', 'PDF 文件超出预览大小限制。');
}

/**
 * 云端沙箱（Linux，无 Swift/PDFKit）的 PDF 分页渲染。
 * 用纯 JS 的 pdfjs-dist 解析 + @napi-rs/canvas（预编译二进制）栅格化，
 * 返回与本机 Swift 适配器完全一致的 { png, pageCount } 结构。
 * 文档对象按文件身份缓存（LRU 2 份）：翻页不再每次重读并重新解析整份 PDF；
 * 同一文档的页渲染串行执行，避免 pdfjs worker 并发冲突。
 */
export function createCloudPdfPreview() {
  const docs = new Map<string, Promise<DocumentEntry>>();
  const order: string[] = [];
  let queue: Promise<unknown> = Promise.resolve();

  function retire(key: string) {
    const entry = docs.get(key);
    docs.delete(key);
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
    void entry?.then(item => item.doc.destroy()).catch(() => undefined);
  }

  async function documentFor(file: FileHandle, stats: { size: number; dev: number; ino: number; mtimeMs: number }): Promise<DocumentEntry> {
    const key = [stats.dev, stats.ino, stats.size, stats.mtimeMs].join(':');
    const existing = docs.get(key);
    if (existing) {
      if (order[order.length - 1] !== key) {
        order.splice(order.indexOf(key), 1);
        order.push(key);
      }
      return existing;
    }
    const loading = (async () => {
      // 显式从偏移 0 读取：file.readFile() 会从当前指针读取，第二次调用会返回空。
      const buffer = Buffer.allocUnsafe(stats.size);
      const { bytesRead } = await file.read(buffer, 0, stats.size, 0).catch(() => { throw failed(); });
      if (bytesRead !== stats.size) throw failed();
      // 复制一份：pdfjs 会把 data 的底层 buffer 转移给 worker，避免影响调用方的 Buffer。
      const task = pdfjs.getDocument({
        data: new Uint8Array(buffer),
        ...({ useWorkerFetch: false, isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
          standardFontDataUrl } as object),
      });
      try {
        const doc = await task.promise as DisposableDocument;
        return { doc, pageCount: doc.numPages };
      } catch {
        throw failed();
      }
    })();
    docs.set(key, loading);
    order.push(key);
    loading.catch(() => {
      if (docs.get(key) === loading) {
        docs.delete(key);
        const index = order.indexOf(key);
        if (index >= 0) order.splice(index, 1);
      }
    });
    while (order.length > maxCachedDocuments) retire(order[0]!);
    return loading;
  }

  async function render(file: FileHandle, page: number, signal: AbortSignal): Promise<Preview> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new PdfPreviewError(400, 'INVALID_PAGE', 'PDF 页码必须是大于零的整数。');
    }
    const stats = await file.stat().catch(() => { throw failed(); });
    if (!stats.isFile() || stats.size === 0) throw failed();
    if (stats.size > maxAssetBytes) throw fileTooLarge();
    signal.throwIfAborted();

    const entry = await documentFor(file, stats);
    if (page > entry.pageCount) throw failed();

    const run = queue.then(async () => {
      signal.throwIfAborted();
      try {
        const pdfPage = await entry.doc.getPage(page);
        signal.throwIfAborted();
        const viewport = pdfPage.getViewport({ scale: renderScale });
        const scale = Math.min(1, maxSide / Math.max(viewport.width, viewport.height));
        const sized = scale < 1 ? pdfPage.getViewport({ scale: renderScale * scale }) : viewport;
        const width = Math.max(1, Math.floor(sized.width));
        const height = Math.max(1, Math.floor(sized.height));
        const canvas = createCanvas(width, height);
        const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, width, height);
        const params = { canvasContext: context, viewport: sized, canvas } as unknown as Parameters<typeof pdfPage.render>[0];
        await pdfPage.render(params).promise;
        signal.throwIfAborted();
        const png = Buffer.from(canvas.toBuffer('image/png'));
        return { png, pageCount: entry.pageCount };
      } catch (error) {
        if (error instanceof PdfPreviewError) throw error;
        throw failed();
      }
    });
    queue = run.catch(() => undefined);
    return run;
  }

  async function close() {
    const keys = [...docs.keys()];
    await Promise.allSettled(keys.map(key => docs.get(key)?.then(item => item.doc.destroy()).catch(() => undefined)));
    keys.forEach(key => { docs.delete(key); });
    order.length = 0;
  }

  return { render, close };
}
