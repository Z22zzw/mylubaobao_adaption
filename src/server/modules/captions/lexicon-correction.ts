/**
 * L2 确定性规则纠错（不依赖 LLM）。
 *
 * 价值有两层：
 * 1. 没有 LLM 凭据或 LLM 超时时，系统仍能修掉「热词附近的一字之差」；
 * 2. LLM 路径的护栏——热词命中是硬约束，LLM 不得把热词改坏。
 *
 * 只做低风险替换：热词近似、显式别名表。绝不猜同音字改写整句。
 */

export interface CorrectionEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  reason: string;
  confidence: number;
}

export interface RuleCorrectionResult {
  text: string;
  edits: CorrectionEdit[];
  changed: boolean;
}

/** 中文口语里最常被插进词中间的单字助词/量词。 */
const particles = new Set(['的', '了', '地', '得', '个']);

/**
 * 常用虚词/功能字：出现在「差异位」时说明这是正常中文搭配，不是同音误写。
 * 空白字符也计入——它是天然分词间隔，不是同音误写。若不排除，
 * 「开复盘 的会」这类带空格的口播文本会被替换成「开复盘会的会」这种垃圾。
 */
const functionChars = new Set([...'的之了和与在是有就都也还又把被给对从向上下里外前后中个这那他她它们吗呢吧啊', ' ', '\t', '\u3000']);

/** 长度差 ≤1 时的「一次编辑内」判定，用于热词近似匹配。 */
export function withinOneEdit(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  let short = left;
  let long = right;
  if (left.length > right.length) {
    short = right;
    long = left;
  }
  const sameLength = short.length === long.length;
  let leftIndex = 0;
  let rightIndex = 0;
  let skipped = false;
  while (leftIndex < short.length && rightIndex < long.length) {
    if (short[leftIndex] === long[rightIndex]) {
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    if (sameLength) {
      leftIndex += 1;
      rightIndex += 1;
    } else {
      rightIndex += 1;
    }
  }
  return true;
}

/**
 * 在等长窗口上找与热词「一字之差」的位置，要求共享至少 50% 字符。
 *
 * 额外排除「差异字是常用虚词」的窗口：像「复盘之」这种是正常中文，
 * 把它改成「复盘会」属于凭空造错，宁可放过一次纠错也不能制造新错。
 */
function findNearMiss(text: string, hotword: string): { start: number; end: number } | null {
  const size = hotword.length;
  if (text.length < size) return null;
  let best: { start: number; end: number } | null = null;
  let bestShared = 0;
  for (let start = 0; start + size <= text.length; start += 1) {
    const window = text.slice(start, start + size);
    let shared = 0;
    for (let index = 0; index < size; index += 1) {
      if (window[index] === hotword[index]) shared += 1;
    }
    if (shared < Math.max(2, Math.floor((size + 1) / 2))) continue;
    if (best !== null && shared <= bestShared) continue;
    if (!withinOneEdit(window, hotword) || window === hotword) continue;
    // 首个差异位决定这次替换是否安全；按码元下标比对，与窗口切分口径一致。
    let differing = '';
    for (let index = 0; index < size; index += 1) {
      if (window[index] !== hotword[index]) {
        differing = window[index];
        break;
      }
    }
    if (functionChars.has(differing)) continue;
    best = { start, end: start + size };
    bestShared = shared;
  }
  return best;
}

/**
 * 找出「热词被单个助词切开」的位置，返回需要整体替换的区间。
 *
 * 例：复盘 的 会 → 命中，区间覆盖「复盘的会」。
 * 只允许每个字符之间最多插一个助词，避免把长句里相距很远的同字误连起来。
 */
function findSplitByParticle(text: string, hotword: string): { start: number; end: number } | null {
  const size = hotword.length;
  for (let start = 0; start < Math.max(1, text.length - size + 1); start += 1) {
    let index = start;
    let matched = 0;
    while (matched < size && index < text.length) {
      if (text[index] === hotword[matched]) {
        matched += 1;
        index += 1;
        continue;
      }
      // 不是助词，或连续两个助词 → 这次起点不成立
      if (matched > 0 && particles.has(text[index])) {
        if (index + 1 < text.length && text[index + 1] === hotword[matched]) {
          index += 1;
          continue;
        }
      }
      break;
    }
    if (matched === size && index > start) return { start, end: index };
  }
  return null;
}

export interface LexiconOptions {
  hotwords?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
}

export function applyLexiconRules(text: string, { hotwords = [], aliases = {} }: LexiconOptions = {}): RuleCorrectionResult {
  if (!text) return { text, edits: [], changed: false };

  const edits: CorrectionEdit[] = [];
  let result = text;

  for (const [source, target] of Object.entries(aliases)) {
    if (!source || source === target) continue;
    let start = result.indexOf(source);
    while (start >= 0) {
      edits.push({ start, end: start + source.length, from: source, to: target, reason: '显式别名', confidence: 0.99 });
      result = result.slice(0, start) + target + result.slice(start + source.length);
      start = result.indexOf(source, start + target.length);
    }
  }

  if (hotwords.length) {
    // 长词优先，避免「复盘会」被「复盘」先吃掉一半。
    const ordered = [...hotwords].sort((left, right) => right.length - left.length);

    // 先处理「热词被语气助词切开」：复盘 的 会 → 复盘会。
    // 这类必须整体吞掉助词；若当等长近似替换，会得到「复盘会会」这种更离谱的文本。
    for (const hotword of ordered) {
      if (hotword.length < 3 || result.includes(hotword)) continue;
      const span = findSplitByParticle(result, hotword);
      if (!span) continue;
      edits.push({
        start: span.start, end: span.end, from: result.slice(span.start, span.end), to: hotword,
        reason: '热词去助词', confidence: 0.9,
      });
      result = result.slice(0, span.start) + hotword + result.slice(span.end);
    }

    // 热词只做「等长近似」替换：多字/少字的热词猜测风险高，交由主动确认。
    for (const hotword of ordered) {
      if (hotword.length < 2 || result.includes(hotword)) continue;
      const span = findNearMiss(result, hotword);
      if (!span) continue;
      edits.push({
        start: span.start, end: span.end, from: result.slice(span.start, span.end), to: hotword,
        reason: '热词近似', confidence: 0.92,
      });
      result = result.slice(0, span.start) + hotword + result.slice(span.end);
    }
  }

  return { text: result, edits, changed: result !== text };
}
