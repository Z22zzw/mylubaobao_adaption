import type { FileHandle } from 'node:fs/promises';
import { PdfPreviewError } from './pdf-preview.ts';

type Preview = { png: Buffer; pageCount: number };
type Renderer = {
  render(file: FileHandle, page: number, signal: AbortSignal): Promise<Preview>;
  close(): Promise<void>;
};
type Logger = (event: string, detail: Record<string, unknown>) => void;

// 主渲染器本身不可用（工具链缺失、沙箱被拒、准备超时）才降级；文件损坏/加密/越界等错误原样返回。
const toolchainCodes = new Set(['PDF_PREVIEW_UNAVAILABLE', 'PDF_PREVIEW_BUILD_TIMEOUT']);

/**
 * 本机 Swift/PDFKit 渲染器失败时自动切到云端 pdfjs 渲染器。
 * 首次确认工具链不可用后记住降级，后续请求不再每次等本机失败。
 */
export function createPdfPreviewWithFallback(primary: Renderer, fallback: Renderer, log?: Logger): Renderer & { degraded(): boolean } {
  let isDegraded = false;
  return {
    degraded: () => isDegraded,
    async render(file: FileHandle, page: number, signal: AbortSignal): Promise<Preview> {
      if (!isDegraded) {
        try {
          return await primary.render(file, page, signal);
        } catch (error) {
          const code = error instanceof PdfPreviewError ? error.code : '';
          if (!toolchainCodes.has(code)) throw error;
          isDegraded = true;
          log?.('pdf.preview.degraded', { code });
        }
      }
      return fallback.render(file, page, signal);
    },
    async close() {
      await Promise.allSettled([primary.close(), fallback.close()]);
    },
  };
}
