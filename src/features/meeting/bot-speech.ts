import type { WallEntry } from './use-interaction-display.ts';

/** 鲁宝宝发言在画布浮层的单条展示时长与等待队列上限（默认决策 D3）。 */
export const BOT_SPEECH_DURATION_MS = 12_000;
export const BOT_SPEECH_MAX_QUEUE = 2;
/** TightWall 优先展示鲁宝宝发言的时间窗口。 */
export const BOT_SPEECH_TIGHT_WINDOW_MS = 60_000;

/** 浮层允许播报的鲁宝宝发言类型（入场欢迎虽在 botMessages 中，但不在白名单，不触发浮层/语音播报）。 */
export type BotSpeechKind = 'reply' | 'summary' | 'share' | 'question';

const speechKinds: ReadonlySet<WallEntry['kind']> = new Set<BotSpeechKind>(['reply', 'summary', 'share', 'question']);
const tightKinds: ReadonlySet<WallEntry['kind']> = new Set<BotSpeechKind>(['summary', 'share', 'question']);

export function isBotSpeechKind(kind: WallEntry['kind']): kind is BotSpeechKind {
  return speechKinds.has(kind);
}

/** 浮层类型标签：与互动墙的「小结 / 观点 / 提问」一致，回复用「回应」。 */
export function botSpeechLabel(kind: BotSpeechKind): string {
  switch (kind) {
    case 'summary': return '小结';
    case 'share': return '观点';
    case 'question': return '提问';
    default: return '回应';
  }
}

/**
 * 从鲁宝宝发言列表中挑出尚未播报的新发言：
 * - 只取鲁宝宝的回复 / 小结 / 观点 / 提问；
 * - 按 createdAt 升序（同一毫秒按 id 稳定排序），保证播报顺序与发生顺序一致。
 */
export function botSpeechNewItems(known: ReadonlySet<string>, entries: readonly WallEntry[]): WallEntry[] {
  return entries
    .filter(item => item.bot === true && isBotSpeechKind(item.kind) && !known.has(item.id))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/**
 * 入队并限制等待队列：
 * - 同一条发言不会重复入队；
 * - 队列未满直接追加；
 * - 已满时保留正在播报的第一条，用最新一条替换等待中最旧的一条，避免积压过多过期播报。
 */
export function enqueueBotSpeech(
  queue: readonly WallEntry[],
  next: WallEntry,
  cap: number = BOT_SPEECH_MAX_QUEUE,
): WallEntry[] {
  if (queue.some(item => item.id === next.id)) return [...queue];
  if (queue.length < cap) return [...queue, next];
  if (cap <= 1) return [...queue];
  return [...queue.slice(0, cap - 1), next];
}

/**
 * TightWall 优先展示条件：最新一条鲁宝宝发言（按 createdAt）在 60 秒内，且类型为小结 / 观点 / 提问。
 * 最新一条若是普通回复（reply）或已超出窗口，返回 undefined，保持原「最高赞问题」优先规则。
 */
export function latestTightBotSpeech(
  entries: readonly WallEntry[],
  nowMs: number,
  windowMs: number = BOT_SPEECH_TIGHT_WINDOW_MS,
): WallEntry | undefined {
  let latest: WallEntry | undefined;
  for (const item of entries) {
    if (item.bot !== true) continue;
    if (!latest || item.createdAt > latest.createdAt || (item.createdAt === latest.createdAt && item.id > latest.id)) {
      latest = item;
    }
  }
  if (!latest || !tightKinds.has(latest.kind)) return undefined;
  const age = nowMs - latest.createdAt;
  return age >= 0 && age <= windowMs ? latest : undefined;
}
