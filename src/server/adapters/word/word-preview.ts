import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maxAssetBytes } from '../../../contracts/assets.ts';
import { validateAsset } from '../../modules/assets/asset-formats.ts';
import { zipEntries } from '../../modules/assets/office-formats.ts';
import { PdfPreviewError, type createPdfPreview } from '../pdf/pdf-preview.ts';

type Format = 'doc' | 'docx';
type PdfRenderer = ReturnType<typeof createPdfPreview>['render'];
type Cached = { directory: string; path: string; readers: number };
type ConversionSource = { file: FileHandle; entry?: Cached };
type Conversion = { key: string; controller: AbortController; sources: Set<ConversionSource>; result: Promise<Cached> };

const maxPdfBytes = 32 * 1024 * 1024;
const maxExpandedBytes = 128 * 1024 * 1024;
const maxCachedDocuments = 4;
const conversionTimeoutMs = 40_000;
const baselineFonts = [
  '/System/Library/Fonts/STHeiti Light.ttc',
  '/System/Library/Fonts/Supplemental/Songti.ttc',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
];

export class WordPreviewError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const unavailable = () => new WordPreviewError(503, 'WORD_PREVIEW_UNAVAILABLE', '本机 Word 预览不可用，请检查 LibreOffice 转换器配置。');
const invalid = () => new WordPreviewError(422, 'WORD_PREVIEW_INVALID', '无法读取此 Word 课件，请重新上传未加密且完整的文件。');
const tooLarge = () => new WordPreviewError(413, 'WORD_PREVIEW_TOO_LARGE', 'Word 课件超出本机预览大小限制。');
const failed = () => new WordPreviewError(422, 'WORD_PREVIEW_FAILED', '无法生成 Word 课件页图，请检查文件是否可正常打开。');
const busy = () => new WordPreviewError(503, 'WORD_PREVIEW_BUSY', '本机正在准备其他 Word 课件，请稍后重试。');
const pageNotFound = () => new WordPreviewError(404, 'WORD_PREVIEW_PAGE_NOT_FOUND', '该 Word 页码不存在。');

async function converterPath(configured: string) {
  if (process.platform !== 'darwin' || !isAbsolute(configured)) throw unavailable();
  try {
    const executable = await realpath(configured);
    if (!/\/[^/]+\.app\/Contents\/MacOS\/soffice$/.test(executable) || !(await stat(executable)).isFile()) throw unavailable();
    await access(executable, constants.X_OK);
    return executable;
  } catch {
    throw unavailable();
  }
}

async function requireBaselineFonts() {
  try {
    await Promise.any(baselineFonts.map(path => access(path, constants.R_OK)));
  } catch {
    throw new WordPreviewError(503, 'WORD_PREVIEW_FONTS_UNAVAILABLE', '本机缺少可读取的简体中文基础字体，无法预览 Word。');
  }
}

function sandboxPolicy(executable: string, work: string) {
  const bundle = dirname(dirname(dirname(executable)));
  const writable = ['out', 'home', 'tmp', 'profile', 'font-cache'].map(name => join(work, name));
  const subpath = (path: string) => `(subpath ${JSON.stringify(path)})`;
  const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
  const readable = [bundle, work, '/System/Library', '/usr/lib', '/usr/share', '/private/var/db/timezone'].map(subpath)
    .concat(['/', '/dev/null', '/dev/random', '/dev/urandom', '/private/etc/localtime'].map(literal));
  // dyld needs access to the root entry, but the exact literal grants no descendants.
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)',
    `(deny process-exec (require-not ${literal(executable)}))`,
    `(deny file-read-data (require-all ${readable.map(rule => `(require-not ${rule})`).join(' ')}))`,
    `(allow file-write* ${writable.map(subpath).join(' ')} ${literal('/dev/null')})`,
  ].join('\n');
}

async function checkedInput(file: FileHandle, format: Format, size: number, signal: AbortSignal) {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(bytes, offset, Math.min(size - offset, 1024 * 1024), offset);
    if (!bytesRead) throw invalid();
    offset += bytesRead;
  }
  if (format === 'docx') {
    const entries = zipEntries(bytes, 4096);
    if (!entries) throw invalid();
    let expanded = 0;
    for (const entry of entries.values()) expanded += entry.expanded;
    if (expanded > maxExpandedBytes) throw tooLarge();
  }
  if ('error' in validateAsset(`input.${format}`, undefined, bytes)) throw invalid();
  signal.throwIfAborted();
  return bytes;
}

function waitForConversion<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', abort);
    void promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

function runConverter(executable: string, work: string, format: Format, signal: AbortSignal) {
  signal.throwIfAborted();
  const output = join(work, 'out');
  const profile = join(work, 'profile');
  return new Promise<void>((resolve, reject) => {
    // Set per-process CPU and file limits before applying the sandbox. All paths pass as argv.
    const processLimits = `ulimit -t 30 && ulimit -f ${maxPdfBytes / 512} && exec /usr/bin/sandbox-exec "$@"`;
    const child = spawn('/bin/sh', ['-c', processLimits, 'word-preview', '-p', sandboxPolicy(executable, work), executable,
      `-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--nodefault', '--nofirststartwizard',
      '--convert-to', 'pdf:writer_pdf_Export', '--outdir', output, join(work, `input.${format}`),
    ], {
      detached: true, stdio: 'ignore', cwd: work,
      env: {
        PATH: '/usr/bin:/bin', HOME: join(work, 'home'), TMPDIR: join(work, 'tmp'), LANG: 'en_US.UTF-8',
        FONTCONFIG_FILE: join(work, 'fonts.conf'), FONTCONFIG_PATH: work, XDG_CACHE_HOME: join(work, 'font-cache'),
      },
    });
    const abort = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The converter may have already exited. */ }
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => reject(unavailable()));
    child.once('close', (code, killedBy) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (killedBy === 'SIGXFSZ') reject(tooLarge());
      else if (code !== 0) reject(failed());
      else resolve();
    });
  });
}

async function openPdf(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw failed(); });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0) throw failed();
    if (info.size > maxPdfBytes) throw tooLarge();
    const signature = Buffer.alloc(5);
    await file.read(signature, 0, signature.length, 0);
    if (signature.toString('ascii') !== '%PDF-') throw failed();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function createWordPreview({ executable, renderPdfPage }: { executable: string | undefined; renderPdfPage: PdfRenderer }) {
  const shutdown = new AbortController();
  const operations = new Set<Promise<unknown>>();
  const cache = new Map<string, Cached>();
  let conversion: Conversion | undefined;
  let closing: Promise<void> | undefined;

  async function convert(sources: Conversion['sources'], format: Format, size: number, signal: AbortSignal): Promise<Cached> {
    let bytes: Buffer | undefined;
    for (const source of sources) {
      try {
        bytes = await checkedInput(source.file, format, size, signal);
        break;
      } catch (error) {
        if (sources.has(source)) throw error;
      }
    }
    if (!bytes) throw invalid();
    const converter = await converterPath(executable!);
    await requireBaselineFonts();
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'mylubaobao-word-preview-')));
    const path = join(directory, 'out', 'input.pdf');
    try {
      for (const name of ['out', 'home', 'tmp', 'profile', 'font-cache']) await mkdir(join(directory, name), { mode: 0o700 });
      const profileUser = join(directory, 'profile', 'user');
      await mkdir(profileUser, { mode: 0o700 });
      await writeFile(join(directory, `input.${format}`), bytes, { mode: 0o600, signal });
      await writeFile(join(profileUser, 'registrymodifications.xcu'),
        '<?xml version="1.0"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>',
        { mode: 0o600, signal });
      await writeFile(join(directory, 'fonts.conf'),
        `<?xml version="1.0"?><fontconfig><dir>/System/Library/Fonts</dir><dir>/System/Library/Fonts/Supplemental</dir><cachedir>${join(directory, 'font-cache')}</cachedir><alias><family>sans-serif</family><prefer><family>Heiti SC</family><family>Arial Unicode MS</family></prefer></alias><alias><family>serif</family><prefer><family>Songti SC</family><family>Arial Unicode MS</family></prefer></alias></fontconfig>`,
        { mode: 0o600, signal });
      const timeout = AbortSignal.timeout(conversionTimeoutMs);
      try {
        await runConverter(converter, directory, format, AbortSignal.any([signal, timeout]));
      } catch (error) {
        signal.throwIfAborted();
        if (timeout.aborted) throw new WordPreviewError(503, 'WORD_PREVIEW_TIMEOUT', '生成 Word 课件预览超时，请重试。');
        throw error;
      }
      signal.throwIfAborted();
      const pdf = await openPdf(path);
      await pdf.close();
      await Promise.all([`input.${format}`, 'home', 'tmp', 'profile', 'font-cache', 'fonts.conf'].map(name =>
        rm(join(directory, name), { recursive: true, force: true })));
      signal.throwIfAborted();
      return { directory, path, readers: 0 };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async function startConversion(key: string, sources: Conversion['sources'], format: Format, size: number, signal: AbortSignal) {
    if (cache.size >= maxCachedDocuments) {
      const oldest = Array.from(cache).find(([, cached]) => !cached.readers);
      if (!oldest) throw busy();
      cache.delete(oldest[0]);
      await rm(oldest[1].directory, { recursive: true, force: true });
    }
    const entry = await convert(sources, format, size, signal);
    for (const source of sources) {
      source.entry = entry;
      entry.readers++;
    }
    cache.set(key, entry);
    return entry;
  }

  async function getConverted(key: string, file: FileHandle, format: Format, size: number, signal: AbortSignal) {
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      cached.readers++;
      return cached;
    }
    if (conversion?.controller.signal.aborted) {
      await waitForConversion(conversion.result.catch(() => undefined), signal);
      return getConverted(key, file, format, size, signal);
    }
    if (conversion && conversion.key !== key) throw busy();
    const source: ConversionSource = { file };
    if (!conversion) {
      const controller = new AbortController();
      const sources = new Set([source]);
      const result = startConversion(key, sources, format, size, AbortSignal.any([controller.signal, shutdown.signal]));
      const started = { key, controller, sources, result };
      conversion = started;
      const done = () => { if (conversion === started) conversion = undefined; };
      void result.then(done, done);
    }
    const shared = conversion;
    shared.sources.add(source);
    try {
      return await waitForConversion(shared.result, signal);
    } catch (error) {
      if (source.entry) source.entry.readers--;
      throw error;
    } finally {
      shared.sources.delete(source);
      if (!shared.sources.size && conversion === shared) shared.controller.abort();
    }
  }

  async function loadPage(file: FileHandle, format: Format, page: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!executable) throw unavailable();
    if (!Number.isSafeInteger(page) || page < 1) throw new WordPreviewError(400, 'INVALID_PAGE', 'Word 页码必须是大于零的整数。');
    const info = await file.stat({ bigint: true }).catch(() => { throw invalid(); });
    if (!info.isFile() || info.size === 0n) throw invalid();
    if (info.size > maxAssetBytes) throw tooLarge();
    signal.throwIfAborted();
    const key = [format, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const entry = await getConverted(key, file, format, Number(info.size), signal);
    let pdf: FileHandle | undefined;
    try {
      signal.throwIfAborted();
      pdf = await openPdf(entry.path);
      return await renderPdfPage(pdf, page, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof PdfPreviewError)) throw error;
      if (error.code === 'PDF_PREVIEW_PAGE_NOT_FOUND') throw pageNotFound();
      if (error.statusCode === 503) throw new WordPreviewError(503, 'WORD_PREVIEW_UNAVAILABLE', '本机 Word 页图暂不可用，请稍后重试。');
      throw failed();
    } finally {
      entry.readers--;
      await pdf?.close();
    }
  }

  function render(file: FileHandle, format: Format, page: number, signal: AbortSignal) {
    const operation = loadPage(file, format, page, AbortSignal.any([shutdown.signal, signal]));
    operations.add(operation);
    const done = () => { operations.delete(operation); };
    void operation.then(done, done);
    return operation;
  }

  function close() {
    shutdown.abort();
    closing ??= (async () => {
      await Promise.allSettled(operations);
      await Promise.allSettled([conversion?.result]);
      await Promise.all([...cache.values()].map(({ directory }) => rm(directory, { recursive: true, force: true })));
      cache.clear();
    })();
    return closing;
  }

  return { render, close };
}
