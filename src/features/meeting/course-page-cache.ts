import { meetingApi } from './meeting-api.ts';

type PagedKind = 'pdf' | 'word';
type Entry = { promise: Promise<{ url: string; pageCount: number }>; url?: string; pageCount?: number; used: number };

const maxEntries = 48;
const entries = new Map<string, Entry>();
let clock = 0;

/**
 * 课件页图缓存（仿 PPT 的 ppt-deck-cache）：按 资产 + 类型 + 页码 + 版式比例 缓存已取过的页图，
 * 讲台、控台监看、缩略图共享同一份；翻页、组件重挂载、来回切页都直接命中，不再请求服务端。
 * 共享请求不绑定组件 AbortSignal：组件卸载只取消自己的等待，请求继续完成并留在缓存里。
 */
function keyOf(id: string, kind: PagedKind, page: number, aspect: number | undefined) {
  return [id, kind, page, aspect === undefined ? 'a4' : aspect.toFixed(3)].join(':');
}

function prune() {
  if (entries.size <= maxEntries) return;
  const idle = [...entries.entries()].sort((a, b) => a[1].used - b[1].used);
  for (const [key, entry] of idle) {
    if (entries.size <= maxEntries) break;
    entries.delete(key);
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
}

export function peekCoursePage(id: string, kind: PagedKind, page: number, aspect: number | undefined) {
  const entry = entries.get(keyOf(id, kind, page, aspect));
  return entry?.url && entry.pageCount ? { url: entry.url, pageCount: entry.pageCount } : undefined;
}

export function loadCoursePage(id: string, kind: PagedKind, page: number, aspect: number | undefined, signal?: AbortSignal) {
  const key = keyOf(id, kind, page, aspect);
  let entry = entries.get(key);
  if (entry) {
    entry.used = ++clock;
  } else {
    const record: Entry = { promise: undefined as unknown as Promise<{ url: string; pageCount: number }>, used: ++clock };
    record.promise = meetingApi.pagePreview(id, kind, page, new AbortController().signal, aspect).then(result => {
      const url = URL.createObjectURL(result.blob);
      record.url = url;
      record.pageCount = result.pageCount;
      return { url, pageCount: result.pageCount };
    }).catch(error => {
      if (entries.get(key) === record) entries.delete(key);
      throw error;
    });
    // 预取或等待方都不处理拒绝时避免 unhandled rejection；调用方仍拿到同一错误。
    void record.promise.catch(() => undefined);
    entries.set(key, record);
    entry = record;
    prune();
  }
  const shared = entry;
  if (!signal) return shared.promise;
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<{ url: string; pageCount: number }>((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    shared.promise.then(value => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

/** 空闲预取相邻页：翻页时直接命中缓存。已缓存或越界则跳过。 */
export function prefetchCoursePage(id: string, kind: PagedKind, page: number, aspect: number | undefined, pageCount: number) {
  if (page < 1 || page > pageCount) return;
  if (entries.has(keyOf(id, kind, page, aspect))) return;
  void loadCoursePage(id, kind, page, aspect).catch(() => undefined);
}
