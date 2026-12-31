import type { FileHandle } from 'node:fs/promises';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { maxAssetBytes } from '../../../contracts/assets.ts';
import { readZipXml, zipEntries } from '../../modules/assets/office-formats.ts';
import { WordPreviewError } from './word-preview.ts';

type Preview = { png: Buffer; pageCount: number };
type Format = 'doc' | 'docx';
type Align = 'left' | 'center';
type Block = { text: string; size: number; bold: boolean; align: Align; indent: number; gapBefore: number; gapAfter: number };
type Line = { text: string; size: number; bold: boolean; align: Align; indent: number; width: number; height: number };

const lineHeightRatio = 1.55;

type Layout = {
  pageWidth: number; pageHeight: number; margin: number; bodySize: number;
  contentWidth: number; contentHeight: number; footerSize: number; footerReserve: number;
};

/**
 * 页面版式：未传 aspect 时保持原 A4 竖版（960 × 1358）；传了课件选框宽高比时按比例重排，
 * 长边固定 1280（16:9 → 1280×720，4:3 → 1280×960，9:16 → 720×1280），
 * 边距与字号按短边推导，使页图比例与选框一致、不留大片空白。
 */
function layoutOf(aspect: number | undefined): Layout {
  if (!aspect) {
    const pageWidth = 960, pageHeight = 1358, margin = 96, bodySize = 30, footerSize = 18, footerReserve = 52;
    return { pageWidth, pageHeight, margin, bodySize, footerSize, footerReserve,
      contentWidth: pageWidth - margin * 2, contentHeight: pageHeight - margin * 2 - footerReserve };
  }
  const long = 1280;
  const pageWidth = aspect >= 1 ? long : Math.max(1, Math.round(long * aspect));
  const pageHeight = aspect >= 1 ? Math.max(1, Math.round(long / aspect)) : long;
  const short = Math.min(pageWidth, pageHeight);
  const margin = Math.max(28, Math.round(short * 0.055));
  const bodySize = Math.min(38, Math.max(24, Math.round(short * 0.042)));
  const footerSize = Math.max(14, Math.round(bodySize * 0.6));
  const footerReserve = Math.round(footerSize * 2.4);
  return { pageWidth, pageHeight, margin, bodySize, footerSize, footerReserve,
    contentWidth: pageWidth - margin * 2, contentHeight: pageHeight - margin * 2 - footerReserve };
}
const maxXmlBytes = 4 * 1024 * 1024;
const maxParagraphs = 4_000;

const invalid = () => new WordPreviewError(422, 'WORD_PREVIEW_INVALID', '无法读取此 Word 课件，请重新上传完整的文件。');
const tooLarge = () => new WordPreviewError(413, 'WORD_PREVIEW_TOO_LARGE', 'Word 课件超出预览大小限制。');
const failed = () => new WordPreviewError(422, 'WORD_PREVIEW_FAILED', '无法生成 Word 课件页图，请检查文件是否可正常打开。');
const pageNotFound = () => new WordPreviewError(404, 'WORD_PREVIEW_PAGE_NOT_FOUND', '该 Word 页码不存在。');
// 旧版 .doc 是二进制格式，纯 JS 无法解析；与其报「文件损坏」，不如直说要做什么。
const legacyDoc = () => new WordPreviewError(415, 'WORD_PREVIEW_DOC_UNSUPPORTED',
  '旧版 .doc 需要本机 Word 排版引擎；请另存为 .docx 或 PDF 后再上传。');

// 字体：macOS 优先系统中文字体，其次 Linux 常见 CJK 字体；命中即用该族名绘制。
const fontCandidates: Array<[path: string, family: string]> = [
  ['/System/Library/Fonts/STHeiti Light.ttc', 'Heiti SC'],
  ['/System/Library/Fonts/Supplemental/Songti.ttc', 'Songti SC'],
  ['/System/Library/Fonts/Supplemental/Arial Unicode.ttf', 'Arial Unicode MS'],
  ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 'Noto Sans CJK SC'],
  ['/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc', 'Noto Sans CJK SC'],
  ['/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf', 'Noto Sans CJK SC'],
  ['/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', 'WenQuanYi Zen Hei'],
  ['/usr/share/fonts/truetype/arphic/uming.ttc', 'AR PL UMing CN'],
  ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'DejaVu Sans'],
];
let fontReady: Promise<string> | undefined;
function ensureFont(): Promise<string> {
  fontReady ??= (async () => {
    for (const [path, family] of fontCandidates) {
      try {
        GlobalFonts.registerFromPath(path, family);
        return family;
      } catch { /* 文件不存在或不可读，继续尝试下一个 */ }
    }
    return 'sans-serif';
  })();
  return fontReady;
}

function fontOf(size: number, bold: boolean, family: string): string {
  return `${bold ? 'bold ' : ''}${size}px "${family}"`;
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

type RawParagraph = { text: string; style: string; bold: boolean; halfPoints?: number; align: Align; firstLineTwips?: number };

/** 从 docx 的 document.xml 提取段落文本与最基础的排版属性（样式名、字号、加粗、居中）。 */
function paragraphsFromDocx(xml: string): RawParagraph[] {
  const paragraphs: RawParagraph[] = [];
  const paragraphRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>|<w:p\b[^>]*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = paragraphRe.exec(xml))) {
    if (paragraphs.length >= maxParagraphs) break;
    const body = match[1] ?? '';
    const texts: string[] = [];
    const textRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textRe.exec(body))) {
      if (textMatch[0].startsWith('<w:br')) texts.push('\n');
      else texts.push(textMatch[1] !== undefined ? decodeXml(textMatch[1]) : '\t');
    }
    const text = texts.join('');
    // 空段落保留为间距，但不必占一整行空间。
    const style = /<w:pStyle\b[^>]*w:val="([^"]*)"/u.exec(body)?.[1] ?? '';
    const bold = /<w:b\b(?![^>]*w:val="(?:0|false|off)")[^>]*\/?>|<w:b\b[^>]*w:val="(?:1|true|on)"/u.test(body);
    const halfPoints = Number(/<w:sz\b[^>]*w:val="(\d+)"/u.exec(body)?.[1] ?? NaN);
    const align: Align = /<w:jc\b[^>]*w:val="center"/u.test(body) ? 'center' : 'left';
    // 首行缩进以 twip（1/20 磅）存储；换算成页面像素后用于首行起笔位置。
    const firstLineTwips = Number(/<w:ind\b[^>]*w:firstLine="(\d+)"/u.exec(body)?.[1] ?? NaN);
    paragraphs.push({
      text: text.replace(/\n+$/u, ''),
      style, bold, align,
      ...(Number.isFinite(halfPoints) && halfPoints > 0 ? { halfPoints } : {}),
      ...(Number.isFinite(firstLineTwips) && firstLineTwips > 0 ? { firstLineTwips } : {}),
    });
  }
  return paragraphs;
}

/** 半磅字号 → 页面像素字号；相对正文做上下限，避免异常字号把版面撑爆。 */
function sizeFromHalfPoints(halfPoints: number | undefined, bodySize: number): number | undefined {
  if (!halfPoints) return undefined;
  const px = Math.round((halfPoints / 2) * 1.6);
  return Math.min(Math.max(px, bodySize * 0.75), bodySize * 2.2);
}

/** 标题判定：Word 样式名（Heading1 / 标题 1 / Title）优先，其次按命名习惯兜底。 */
function headingScale(style: string): number {
  const name = style.toLowerCase();
  if (/^(?:title|标题|subject)$/u.test(name)) return 1.9;
  const level = /(\d)/u.exec(name)?.[1];
  if (!level) return 0;
  if (/heading|标题|h[1-6]/u.test(name)) return [1.5, 1.25, 1.1][Number(level) - 1] ?? 0;
  return 0;
}

function toBlocks(paragraphs: RawParagraph[], layout: Layout): Block[] {
  const { bodySize, contentWidth } = layout;
  return paragraphs.map(paragraph => {
    const scale = headingScale(paragraph.style);
    const size = sizeFromHalfPoints(paragraph.halfPoints, bodySize) ?? (scale ? Math.round(bodySize * scale) : bodySize);
    const heading = scale > 0;
    // 首行缩进换算：1 twip = 1/20 磅 ≈ 0.08 页面像素；上限防止异常值把正文挤成一列。
    const indent = paragraph.firstLineTwips
      ? Math.min(Math.round(paragraph.firstLineTwips * 0.08), Math.round(contentWidth * 0.35)) : 0;
    return {
      text: paragraph.text,
      size,
      bold: paragraph.bold || heading,
      align: paragraph.align,
      indent: heading || paragraph.align === 'center' ? 0 : indent,
      gapBefore: heading ? 22 : 0,
      gapAfter: heading ? 12 : 12,
    };
  });
}

/** 按真实字宽换行：只按量出来的像素宽度断行，不再按固定字数硬切。 */
function wrapText(text: string, context: ReturnType<ReturnType<typeof createCanvas>['getContext']>, font: string,
  contentWidth: number, firstWidth = contentWidth): string[] {
  if (!text) return [''];
  context.font = font;
  const lines: string[] = [];
  let current = '';
  let width = 0;
  for (const char of Array.from(text)) {
    const piece = char === '\t' ? '    ' : char;
    for (const unit of Array.from(piece)) {
      const unitWidth = context.measureText(unit).width;
      const limit = lines.length === 0 ? firstWidth : contentWidth;
      if (current && width + unitWidth > limit) {
        lines.push(current);
        current = '';
        width = 0;
      }
      current += unit;
      width += unitWidth;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function paginate(blocks: Block[], context: ReturnType<ReturnType<typeof createCanvas>['getContext']>, family: string, layout: Layout): Line[][] {
  const { contentWidth, contentHeight, bodySize } = layout;
  const pages: Line[][] = [[]];
  let used = 0;
  const push = (line: Line, gapBefore: number, gapAfter: number) => {
    used += gapBefore;
    if (used + line.height > contentHeight && pages.at(-1)!.length) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1)!.push(line);
    used += line.height + gapAfter;
  };
  for (const block of blocks) {
    const firstWidth = contentWidth - block.indent;
    let size = block.size;
    let lines = wrapText(block.text, context, fontOf(size, block.bold, family), contentWidth, firstWidth);
    // 标题只差一两个字就换行（「…纪要」把「要」甩到下一行）非常难看：
    // 逐次缩 8% 直到一行放得下，最多缩三档，仍不行就按两行排。
    if (block.bold && block.size > bodySize * 1.05) {
      for (let guard = 0; guard < 3 && lines.length > 1 && Array.from(lines.at(-1)!).length <= 2; guard += 1) {
        size = Math.max(bodySize, Math.round(size * 0.92));
        lines = wrapText(block.text, context, fontOf(size, block.bold, family), contentWidth, firstWidth);
      }
    }
    const font = fontOf(size, block.bold, family);
    const lineHeight = Math.round(size * lineHeightRatio);
    lines.forEach((text, index) => {
      context.font = font;
      const width = context.measureText(text).width;
      push({ text, size, bold: block.bold, align: block.align, width, height: lineHeight,
        indent: block.align === 'center' || index > 0 ? 0 : block.indent },
        index === 0 ? block.gapBefore : 0, index === lines.length - 1 ? block.gapAfter : 0);
    });
  }
  // 空文档也要有一页，避免页码 1 直接 404。
  if (!pages[0].length) pages[0].push({ text: '', size: bodySize, bold: false, align: 'left', indent: 0, width: 0, height: 0 });
  return pages;
}

/**
 * 无 Word 排版引擎时的纯 JS 预览：解析 docx 的段落、标题层级、加粗、居中与字号，
 * 按真实字宽换行分页后用 canvas 栅格化。表格线与图片不渲染，页面底部会标注「简化预览」。
 * 与本机 LibreOffice 路径返回同一 { png, pageCount } 结构，前端无需分支。
 */
export function createCloudWordPreview({ footer }: { footer?: string } = {}) {
  const documentEntry = 'word/document.xml';
  // 分页结果按 文件身份 + 版式比例 缓存：翻页或重复进入同一课件时不再重读文件、重解 XML、重排。
  const pageCache = new Map<string, { pages: Line[][]; layout: Layout }>();
  const maxCached = 6;

  async function render(file: FileHandle, format: Format, page: number, signal: AbortSignal, aspect?: number): Promise<Preview> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(page) || page < 1) throw pageNotFound();
    if (format !== 'docx') throw legacyDoc();
    const stats = await file.stat().catch(() => { throw failed(); });
    if (!stats.isFile() || stats.size === 0) throw failed();
    if (stats.size > maxAssetBytes) throw tooLarge();
    signal.throwIfAborted();

    const family = await ensureFont();
    signal.throwIfAborted();

    const layout = layoutOf(aspect);
    const cacheKey = [stats.dev, stats.ino, stats.size, stats.mtimeMs, aspect ? aspect.toFixed(3) : 'a4'].join(':');
    let cached = pageCache.get(cacheKey);
    if (!cached) {
      const buffer = Buffer.allocUnsafe(stats.size);
      const { bytesRead } = await file.read(buffer, 0, stats.size, 0).catch(() => { throw failed(); });
      if (bytesRead !== stats.size) throw failed();
      signal.throwIfAborted();

      const entries = zipEntries(buffer, 4096);
      if (!entries || !entries.has(documentEntry)) throw invalid();
      const xml = readZipXml(buffer, entries.get(documentEntry)!, maxXmlBytes);
      if (!xml) throw invalid();
      signal.throwIfAborted();

      const measure = createCanvas(8, 8).getContext('2d');
      cached = { pages: paginate(toBlocks(paragraphsFromDocx(xml), layout), measure, family, layout), layout };
      if (pageCache.size >= maxCached) {
        const oldest = pageCache.keys().next().value;
        if (oldest !== undefined) pageCache.delete(oldest);
      }
      pageCache.set(cacheKey, cached);
    }
    const { pages } = cached;
    if (page > pages.length) throw pageNotFound();

    const { pageWidth, pageHeight, margin, contentWidth, footerSize } = layout;
    const canvas = createCanvas(pageWidth, pageHeight);
    const context = canvas.getContext('2d');
    signal.throwIfAborted();

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, pageWidth, pageHeight);
    context.fillStyle = '#111111';
    context.textBaseline = 'top';
    let y = margin;
    for (const line of pages[page - 1]!) {
      context.font = fontOf(line.size, line.bold, family);
      const x = line.align === 'center' ? margin + Math.max(0, (contentWidth - line.width) / 2) : margin + line.indent;
      if (line.text) context.fillText(line.text, x, y);
      y += line.height;
    }
    if (footer) {
      // 明确告诉授课人这是降级渲染，别把它当成 Word 真实排版。
      context.font = fontOf(footerSize, false, family);
      context.fillStyle = '#8a8a8a';
      context.fillText(footer, margin, pageHeight - margin + 14);
      context.fillStyle = '#111111';
    }
    signal.throwIfAborted();
    const png = Buffer.from(canvas.toBuffer('image/png'));
    return { png, pageCount: pages.length };
  }

  return { render, close: async () => {} };
}
