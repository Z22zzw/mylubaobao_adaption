import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type PreviewPage = { png: Buffer; pageCount: number };

type Doc = { dir: string; pageCount: number; bytes: number; used: number };

const maxDocs = 32;
const maxBytes = 256 * 1024 * 1024;

/**
 * 课件页图缓存（PDF / Word 共用）：同一份资产同一版式（key）每页只渲染一次，
 * 页图落盘复用；同键同页的并发请求共享同一个 Promise，调用方取消不打断共享渲染。
 * 与客户端 PPT 的 ppt-deck-cache 同一思路，避免每次加载/翻页重新渲染。
 */
export function createPreviewCache(directory: string) {
  const docs = new Map<string, Doc>();
  const jobs = new Map<string, Promise<PreviewPage>>();
  let ready: Promise<void> | undefined;
  let clock = 0;

  function init() {
    ready ??= (async () => {
      await mkdir(directory, { recursive: true });
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        try {
          const meta = JSON.parse(await readFile(join(directory, name, 'meta.json'), 'utf8')) as { pageCount?: unknown; bytes?: unknown };
          if (typeof meta.pageCount === 'number' && Number.isSafeInteger(meta.pageCount) && meta.pageCount > 0) {
            docs.set(name, {
              dir: join(directory, name), pageCount: meta.pageCount,
              bytes: typeof meta.bytes === 'number' ? meta.bytes : 0, used: ++clock,
            });
          }
        } catch { /* 不完整或旧格式缓存直接忽略 */ }
      }
    })().catch(() => undefined);
    return ready;
  }

  const hashOf = (key: string) => createHash('sha1').update(key).digest('hex').slice(0, 20);

  function prune() {
    const total = () => [...docs.values()].reduce((sum, doc) => sum + doc.bytes, 0);
    while (docs.size > maxDocs || total() > maxBytes) {
      const oldest = [...docs.entries()].sort((a, b) => a[1].used - b[1].used)[0];
      // 只剩当前文档（单份就超过上限）时不再淘汰，保证本次请求可正常落盘返回。
      if (!oldest || oldest[1].used === clock) break;
      docs.delete(oldest[0]);
      void rm(oldest[1].dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function read(key: string, page: number): Promise<PreviewPage | null> {
    await init();
    const doc = docs.get(hashOf(key));
    if (!doc || page > doc.pageCount) return null;
    try {
      const png = await readFile(join(doc.dir, `${page}.png`));
      doc.used = ++clock;
      return { png, pageCount: doc.pageCount };
    } catch { return null; }
  }

  async function store(key: string, page: number, value: PreviewPage) {
    await init();
    const hash = hashOf(key);
    const dir = join(directory, hash);
    await mkdir(dir, { recursive: true });
    let doc = docs.get(hash);
    if (!doc) {
      doc = { dir, pageCount: value.pageCount, bytes: 0, used: ++clock };
      docs.set(hash, doc);
    }
    doc.pageCount = value.pageCount;
    doc.used = ++clock;
    await writeFile(join(dir, `${page}.png`), value.png);
    doc.bytes += value.png.length;
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ pageCount: doc.pageCount, bytes: doc.bytes }));
    prune();
  }

  return {
    async get(key: string, page: number, run: () => Promise<PreviewPage>): Promise<PreviewPage> {
      const cached = await read(key, page);
      if (cached) return cached;
      const jobKey = `${key}\u0000${page}`;
      const running = jobs.get(jobKey);
      if (running) return running;
      const job = (async () => {
        const value = await run();
        // 落盘失败不影响本次返回（下次重新渲染即可），不把正常页图变成错误。
        await store(key, page, value).catch(() => undefined);
        return value;
      })().finally(() => { jobs.delete(jobKey); });
      jobs.set(jobKey, job);
      return job;
    },
  };
}
