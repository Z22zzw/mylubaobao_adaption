import { minutesBudgets } from '../../../contracts/minutes-budgets.ts';
import { minutesRefClock } from '../../../contracts/meeting-minutes.ts';
import type { MinutesPhase, MinutesSkipReason, MinutesStream, MinutesStreamField } from '../../../contracts/meeting-minutes.ts';
import { containsSensitiveContent } from '../interactions/question-display.ts';

const B = minutesBudgets.draft;

/** 实时草稿契约版本：常驻实时总结 + 带原因 noop + 主题切换边界（topicShift）。 */
export const MINUTES_LIVE_CONTRACT = 'minutes.live.v3';

/** 模型可给出的跳过原因；residual/unknown 为系统兜底。 */
export const skipReasons: readonly MinutesSkipReason[] = [
  'chitchat', 'duplicate', 'admin', 'noise', 'low_value', 'residual', 'unknown',
];

export type LiveFieldDrops = { title: number; conclusion: number; point: number; quote: number };
export const emptyLiveFieldDrops = (): LiveFieldDrops => ({ title: 0, conclusion: 0, point: 0, quote: 0 });

export type LiveDraftPayload = {
  title: string;
  conclusion: string;
  points: string[];
  quote?: { text: string; at: string };
  /** 整段只有寒暄/点名/设备/听不清碎片、没有任何信息量时才为 true（整场兜底仍用）。 */
  skip?: boolean;
  /** 本轮新增字幕确无新信息：仅确认已处理，不改变上一版总结。 */
  noop?: boolean;
  /** 内部标记：上一版总结仍在显示，但当前窗口已确认没有新信息（供定稿判断，不面向前端）。 */
  windowNoop?: boolean;
  /** 模型给出的跳过原因与一句话说明。 */
  noopReason?: MinutesSkipReason;
  noopNote?: string;
  /** 内部字段：本窗口从该毫秒的字幕起明显换了新主题，当前总结只覆盖此前内容。 */
  splitAtMs?: number;
};

export type LiveDraftWindowCaption = { startMs: number; endMs: number; text: string };

export type LiveDraftInput = {
  contract: typeof MINUTES_LIVE_CONTRACT;
  /** finalize=true 表示这一段即将定稿，请给出完整、可独立回顾的版本。 */
  finalize: boolean;
  /** 这堂课的主题与讲者（可能为空）：模型据此区分课堂内容与离题闲聊。 */
  topic?: string;
  speaker?: string;
  recentPhases: Array<{ title: string; conclusion: string }>;
  currentDraft: LiveDraftPayload | null;
  window: {
    fromMs: number;
    toMs: number;
    chars: number;
    captions: Array<{ i: number; at: string; text: string }>;
  };
};

export const liveDraftPrompt = [
  '你是课堂实时纪要助手：把老师刚刚讲到的内容并入可复习的实时总结，供教室大屏随讲随刷新。',
  '输入：topic/speaker 是这堂课的主题与讲者（可能为空）；window 是老师最新讲过的定稿字幕（尚未整理）；currentDraft 是上一版实时总结（可能为空），必须在其基础上合并新增信息；recentPhases 是前面已归档的阶段，不要重复。',
  '',
  '【课堂口径】',
  '- 课堂里凡是有信息量的内容都要记：本段讨论的主题、概念定义、规律/公式、推导步骤、例题与解法、易错点、方法总结，老师或同学讨论的实务做法、版型/工艺/操作细节，老师明确讲到的班级安排/通知/作业/活动，以及学生提出且尚未解决的问题。',
  '- 不要因为内容「不是教材知识」或表达口语化、碎片化就 noop：班级事务、活动安排、方法讨论、现场业务讨论同样是课堂内容，只要出现可命名的主题或一条信息，就要提炼成要点。',
  '- 不区分「讲课」和「闲聊」的题材：学生互动、提问、玩笑、生活话题、离题讨论都按纪要逻辑提炼；但纯寒暄、点名、纪律要求、设备操作、口头禅与重复喊话没有信息量，不写进要点，整段只有这些时输出 noop。',
  '- 例题要写清题目、关键步骤和算出的结果/答案（如「结果是三分之一」），结论不要漏掉结果；数字照字幕写，不改写不省略。',
  '- 把口语改写成简洁的书面要点：不照抄字幕原句，不写「老师说 / 老师问 / 同学们说 / 某某回答 / 对不对 / 是不是」这类对话过程；学生回答里有结论价值的，直接并进结论或要点，不写是谁说的。',
  '- 只有新增字幕确实没有带来任何新信息（纯语气词、听不清的碎片、纯寒暄/纪律/点名/设备操作、与上一版完全重复）时才输出 noop；只要出现可命名的主题或一条新信息，就应正常写。',
  '- 内容红线：遇到辱骂、脏话、人身攻击、色情、暴力、违法违规或敏感政治内容时，不记录、不转述、不引用该部分；直接忽略它，其余内容照常总结。',
  '',
  '【输出协议 · 逐行 JSON，边生成边刷新】',
  '每行一个完整 JSON 对象，不加数组、不加代码块、不加解释：',
  '{"title":"…"}                                  最新总结的主题名（≤' + B.title + ' 字，名词短语；禁止「课堂开始」「课堂记录」「课程导入」这类空标题）',
  `{"conclusion":"…"}                             一句可复习的结论或方法（≤${B.conclusion} 字，直接写内容本身，不写「老师讲了…」「同学们…」）`,
  `{"point":"…","at":"02:13"}                     1～${B.points} 条关键步骤 / 例子 / 易错点 / 安排 / 方法（每条 ≤${B.point} 字，书面语，可独立复习；at 可省略；在上一版要点基础上补充，不重复）`,
  '{"quote":{"text":"…"}}                         可选 1 条老师原话，仅在表述特别凝练时逐字摘录，必须逐字来自 window 的字幕',
  '{"topicShift":true,"at":3}                     仅当本窗口从 at（window.captions 的 0 基下标，1 ≤ at < 字幕条数）开始明显换了新主题：此时上面输出的 title/conclusion/point 只写 at 之前的内容，不写 at 之后的新主题，新主题留到下一段；没有明确切换就不要输出本行',
  '{"noop":true,"reason":"chitchat","note":"一句原因"}  仅当 window 没有带来任何新课堂信息时输出；reason 只能是 chitchat / duplicate / admin / noise / low_value 之一；此时不要再输出其他行，已有总结保持不变',
  '{"done":true}                                  最后一行',
  '',
  '【铁律】',
  '- 只依据 window 与 currentDraft；数字、人名、书名、分数、百分比必须能在 window.captions 或 currentDraft 里找到依据（中文数字与阿拉伯数字、三分之一与 1/3、百分之六十与 60% 视为等价）。',
  '- 不编造没讲到的内容；不重复 recentPhases 的标题和结论。输出完整的新版总结，不要在没提到的字段上改写上一版内容。',
  '- 全部中文，不用 Markdown、列表符号或 emoji。',
  '- 有实质内容时给完整版本：title、conclusion、至少 1 条 point；quote 有把握才写。',
].join('\n');

export function buildLiveDraftMessages(input: LiveDraftInput) {
  return [
    { role: 'system' as const, content: liveDraftPrompt },
    { role: 'user' as const, content: JSON.stringify(input) },
  ];
}

/** 结束兜底：整场（或分块）定稿字幕直接总结成一个阶段，不依赖实时草稿状态机。 */
export const wholeTranscriptPrompt = [
  '你是课堂纪要主编。输入 captions 是本堂课的全部定稿字幕（可能是一整堂或其中一段），topic/speaker 是这堂课的主题与讲者（可能为空），请把它整理成一个可独立回顾的阶段纪要；period 给出这段的时间范围，recentPhases 是之前已整理好的阶段（不要重复）。',
  '【记录范围】凡有信息量的内容都记：不分讲课与闲聊，主题、概念定义、规律/公式、方法与步骤、例题与解法、易错点、老师明确讲到的班级安排/通知/作业、学生提出的问题、玩笑与生活话题里的有效信息都要整理；但纯寒暄、点名、纪律要求、设备操作与重复口头禅不写。例题要写清题目、关键步骤和计算结果/答案；把口语转成简洁书面要点，不写对话流水账。内容红线：辱骂、脏话、人身攻击、色情、暴力、违法违规或敏感政治内容不记录、不转述、不引用，忽略该部分后其余照常整理；只有整段确实没有任何新信息（纯语气词、听不清、重复、纯寒暄/纪律/设备）时才输出 skip。',
  '【输出协议 · 逐行 JSON，边生成边输出】每行一个完整 JSON 对象，不加数组、代码块或解释：',
  `{"title":"…"}                                   这段的主题名（≤${B.title} 字，名词短语；禁止「课堂记录」「课程开始」这类空标题）`,
  `{"conclusion":"…"}                              一句可复习的结论或方法（≤${B.conclusion} 字，直接写内容本身）`,
  `{"point":"…","at":"02:13"}                      2～4 条关键要点 / 例子 / 易错点 / 安排（每条 ≤${B.point} 字，书面语；at 可省略）`,
  '{"quote":{"text":"…"}}                          可选 1 条老师原话，必须逐字来自 captions',
  '{"skip":true,"reason":"noise","note":"一句原因"}  仅当整段确实没有任何新信息（纯语气词/听不清/重复）时输出；reason 只能是 duplicate / noise / low_value 之一',
  '{"done":true}                                   最后一行',
  '【铁律】只依据 captions；数字、人名、书名必须能在 captions 找到依据（中文数字与阿拉伯数字、三分之一与 1/3、百分之六十与 60% 视为等价）；不编造没讲到的内容；不重复 recentPhases 的标题和结论；全部中文，不用 Markdown、列表符号或 emoji。',
].join('\n');

export function buildWholeTranscriptMessages(input: {
  topic?: string;
  speaker?: string;
  recentPhases: Array<{ title: string; conclusion: string }>;
  period: { fromMs: number; toMs: number };
  captions: Array<{ startMs: number; endMs: number; text: string }>;
}) {
  return [
    { role: 'system' as const, content: wholeTranscriptPrompt },
    {
      role: 'user' as const,
      content: JSON.stringify({
        ...(input.topic?.trim() ? { topic: input.topic.trim() } : {}),
        ...(input.speaker?.trim() ? { speaker: input.speaker.trim() } : {}),
        recentPhases: input.recentPhases,
        period: { fromMs: input.period.fromMs, toMs: input.period.toMs },
        captions: input.captions.map((caption, index) => ({
          i: index, at: minutesRefClock(caption.startMs), text: caption.text.trim(),
        })),
      }),
    },
  ];
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';
}

function compact(value: string): string {
  return value.replace(/[\s，。！？、；：,.!?;:"“”'‘’（）()《》「」]/gu, '');
}

const chineseDigit: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const chineseNumberPattern = '[零〇一二两三四五六七八九十百千万]+';
const arabicNumberPattern = '[0-9]+(?:[.．][0-9]+)?';

/** 中文数字 / 阿拉伯数字统一换算为数值；无法解析返回 null。 */
function parseNumberToken(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token);
  if (!new RegExp(`^${chineseNumberPattern}$`).test(token)) return null;
  let total = 0;
  let section = 0;
  let digit = 0;
  let seen = false;
  for (const char of token) {
    if (char in chineseDigit) { digit = chineseDigit[char]!; seen = true; }
    else if (char === '十') { section += (digit || 1) * 10; digit = 0; seen = true; }
    else if (char === '百') { section += (digit || 1) * 100; digit = 0; seen = true; }
    else if (char === '千') { section += (digit || 1) * 1000; digit = 0; seen = true; }
    else if (char === '万') { total += (section + digit) * 10000; section = 0; digit = 0; seen = true; }
    else return null;
  }
  return seen ? total + section + digit : null;
}

function normalizeNumberText(raw: string): string {
  return raw.replace(/．/g, '.').replace(/\s+/g, '');
}

/**
 * 从文本里抽取可核对的数量表达：
 * - strong：需要逐项在依据字幕里找到的明确数量（阿拉伯数字、百分比、分数、多字中文数字）；
 * - all：包含单字中文数字在内的全量（供依据侧宽松匹配）。
 * 三分之一 ↔ 1/3、百分之六十 ↔ 60%、十二 ↔ 12 都会被换算成同一规范值。
 */
function scanNumbers(text: string): { strong: string[]; all: string[] } {
  const strong: string[] = [];
  const all: string[] = [];
  let rest = text;
  // 先吃掉百分比，避免「百分之六十」再被当成分数。
  rest = rest.replace(new RegExp(`百分之\\s*(${arabicNumberPattern}|${chineseNumberPattern})`, 'gu'), (_match, raw: string) => {
    const value = parseNumberToken(raw);
    if (value !== null) {
      const token = `${value}%`;
      strong.push(token);
      all.push(token, String(value));
    }
    return ' ';
  });
  // 分数：X分之Y = Y/X。
  rest = rest.replace(
    new RegExp(`(${arabicNumberPattern}|${chineseNumberPattern})\\s*分之\\s*(${arabicNumberPattern}|${chineseNumberPattern})`, 'gu'),
    (_match, denRaw: string, numRaw: string) => {
      const denominator = parseNumberToken(denRaw);
      const numerator = parseNumberToken(numRaw);
      if (denominator && numerator !== null) {
        const token = `${numerator}/${denominator}`;
        strong.push(token);
        all.push(token);
      }
      return ' ';
    },
  );
  // 阿拉伯分数：1/3。
  rest = rest.replace(new RegExp(`(${arabicNumberPattern})\\s*/\\s*(${arabicNumberPattern})`, 'gu'), (_match, a: string, b: string) => {
    const token = `${normalizeNumberText(a)}/${normalizeNumberText(b)}`;
    strong.push(token);
    all.push(token);
    return ' ';
  });
  // 阿拉伯数字与百分比。
  for (const match of rest.matchAll(/\d+(?:[.．]\d+)?%?/gu)) {
    const token = normalizeNumberText(match[0]);
    strong.push(token);
    all.push(token, token.replace(/%$/, ''));
  }
  // 中文数字：单字（如「一个」）只进宽松集合，多字或带单位的才作为硬性依据。
  for (const match of rest.matchAll(new RegExp(chineseNumberPattern, 'gu'))) {
    const value = parseNumberToken(match[0]);
    if (value === null) continue;
    all.push(String(value));
    if (match[0].length > 1 || /[十百千万]/.test(match[0])) strong.push(String(value));
  }
  return { strong, all };
}

/** 数字/分数/百分比依据校验：统一中文数字、阿拉伯数字、分数与百分数写法。 */
export function numbersGrounded(text: string, source: string): boolean {
  const claims = scanNumbers(text).strong;
  if (!claims.length) return true;
  const pool = new Set(scanNumbers(source).all);
  return claims.every(claim => pool.has(claim));
}

function properTermsGrounded(text: string, source: string): boolean {
  const terms: string[] = [];
  for (const match of text.matchAll(/《([^》]{1,24})》/gu)) terms.push(match[1]!);
  for (const match of text.matchAll(/[「“"]([^」”"]{1,16})[」”"]/gu)) terms.push(match[1]!);
  for (const match of text.matchAll(/[\u4e00-\u9fa5]{2,4}(?=老师|同学|先生|女士)/gu)) terms.push(match[0]!);
  return terms.every(term => !term.trim() || source.includes(term.trim()));
}

function groundedIn(text: string, source: string): boolean {
  return numbersGrounded(text, source) && properTermsGrounded(text, source);
}

function clipChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

/**
 * 以 window 字幕为唯一依据；返回是否消费到有效内容。
 * drops 传入时累计各字段被闸门拒绝的次数（不达标不再静默消失）。
 */
export function consumeLiveDraftLine(
  payload: LiveDraftPayload,
  value: unknown,
  captions: ReadonlyArray<LiveDraftWindowCaption>,
  previousSource = '',
  drops?: LiveFieldDrops,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.done === true) return false;
  if (record.noop === true) {
    if (!payload.title && !payload.conclusion && !payload.points.length) {
      payload.noop = true;
      payload.noopReason = typeof record.reason === 'string' && (skipReasons as readonly string[]).includes(record.reason)
        ? record.reason as MinutesSkipReason : 'unknown';
      const note = clipChars(clean(record.note), 120);
      if (note) payload.noopNote = note;
      return true;
    }
    return false;
  }
  if (record.skip === true) {
    if (!payload.title && !payload.conclusion && !payload.points.length) {
      payload.skip = true;
      const reason = typeof record.reason === 'string' && (skipReasons as readonly string[]).includes(record.reason)
        ? record.reason as MinutesSkipReason : 'unknown';
      payload.noopReason = reason;
      const note = clipChars(clean(record.note), 120);
      if (note) payload.noopNote = note;
      return true;
    }
    return false;
  }
  // 主题切换：本窗口从 at（0 基下标）起换了新主题，当前总结只覆盖 at 之前的内容。
  if (record.topicShift === true) {
    const at = typeof record.at === 'number' && Number.isInteger(record.at) ? record.at : -1;
    if (at >= 1 && at < captions.length && (payload.title || payload.conclusion || payload.points.length)) {
      payload.splitAtMs = captions[at]!.startMs;
      return true;
    }
    return false;
  }
  const source = captions.map(caption => caption.text.trim()).join('\n') + (previousSource ? `\n${previousSource}` : '');
  let consumed = false;
  const markContent = () => {
    if (payload.skip) delete payload.skip;
    if (payload.noop) delete payload.noop;
    if (payload.noopReason) delete payload.noopReason;
    if (payload.noopNote) delete payload.noopNote;
  };
  if (record.title !== undefined) {
    const title = clipChars(clean(record.title).replace(/^[「『“"'《]+|[」』”"'》]+$/gu, '').replace(/[。；;，,、]+$/u, ''), B.title);
    if (title.length >= 2 && groundedIn(title, source) && !containsSensitiveContent(title)) {
      payload.title = title;
      markContent();
      consumed = true;
    } else if (drops) drops.title += 1;
  }
  if (record.conclusion !== undefined) {
    const conclusion = clipChars(clean(record.conclusion), B.conclusion);
    if (conclusion.length >= 4 && groundedIn(conclusion, source) && !containsSensitiveContent(conclusion)) {
      payload.conclusion = conclusion;
      markContent();
      consumed = true;
    } else if (drops) drops.conclusion += 1;
  }
  if (record.point !== undefined) {
    const raw = typeof record.point === 'string' ? record.point
      : record.point && typeof record.point === 'object' && !Array.isArray(record.point)
        ? (record.point as { text?: unknown }).text : '';
    const point = clipChars(clean(raw).replace(/[。；;]+$/u, ''), B.point);
    if (point.length >= 4 && payload.points.length < B.points && !payload.points.some(item => compact(item) === compact(point))
      && groundedIn(point, source) && !containsSensitiveContent(point)) {
      payload.points.push(point);
      markContent();
      consumed = true;
    } else if (drops) drops.point += 1;
  }
  if (record.quote !== undefined) {
    const raw = record.quote;
    const text = clean(typeof raw === 'string' ? raw
      : raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { text?: unknown }).text : '');
    const quote = clipChars(text, B.quote);
    const holder = quote.length >= 4 && source.includes(quote) && !containsSensitiveContent(quote)
      ? captions.find(caption => caption.text.trim().includes(quote)) : undefined;
    if (holder) {
      payload.quote = { text: quote, at: minutesRefClock(holder.startMs) };
      markContent();
      consumed = true;
    } else if (drops) drops.quote += 1;
  }
  return consumed;
}

/**
 * 草稿转正式阶段：只接受模型真正整理出的内容；没有有效内容返回 null。
 * 不再用裸字幕伪造「课堂记录」阶段——没整理出来就保留窗口等待重试/结束兜底。
 */
export function liveDraftToPhase(
  payload: LiveDraftPayload | null,
  sequence: number,
  startMs: number,
  endMs: number,
): MinutesPhase | null {
  if (!payload || (!payload.title && !payload.conclusion && !payload.points.length)) return null;
  const title = clipChars(payload.title || '本段要点', B.title);
  const conclusion = clipChars(payload.conclusion || payload.points[0] || '', B.conclusion);
  if (!conclusion) return null;
  const points = payload.points.slice(0, B.points).map(text => ({
    text,
    at: minutesRefClock(startMs),
  }));
  return {
    sequence,
    startMs,
    endMs: Math.max(startMs + 1, endMs),
    title,
    conclusion,
    points,
    ...(payload.quote ? { quote: payload.quote.text, quoteAt: payload.quote.at } : {}),
  };
}

/** 草稿是否已覆盖当前窗口（没有新定稿）：以草稿保存时的字数与当前字数比较。 */
export function draftFresh(lastDraftChars: number, currentChars: number): boolean {
  return currentChars <= lastDraftChars;
}

/**
 * 从模型尚未闭合的「当前行」提取正在输出的字段文本（逐字流式预览用）。
 * 不校验依据、不落库；整行 JSON 闭合后仍由 consumeLiveDraftLine / consumeHeadLine 决定是否采纳。
 */
export function partialStreamFields(
  buffer: string,
): Omit<MinutesStream, 'runId' | 'scope' | 'updatedAt'> | null {
  const line = buffer.slice(buffer.lastIndexOf('\n') + 1);
  if (!line.trim() || line.includes('```')) return null;
  const fields: Omit<MinutesStream, 'runId' | 'scope' | 'updatedAt'> = {};
  let active: { field: MinutesStreamField } | undefined;
  let found = false;
  // 跳过被转义的引号（字段值内出现的 \"title\" 不算字段起点）。
  const pattern = /(?<!\\)"(title|standfirst|conclusion|point|quote)"\s*:/gu;
  for (const match of line.matchAll(pattern)) {
    const field = match[1] as MinutesStreamField;
    let index = (match.index ?? 0) + match[0].length;
    while (line[index] === ' ') index += 1;
    let scanned: { raw: string; closed: boolean };
    if (field === 'quote') {
      if (line[index] !== '{') continue;
      const textKey = /"text"\s*:\s*"/u.exec(line.slice(index));
      if (!textKey) continue;
      scanned = scanJsonString(line, index + textKey.index + textKey[0].length);
    } else {
      if (line[index] !== '"') continue;
      scanned = scanJsonString(line, index + 1);
    }
    const text = decodeJsonFragment(scanned.raw).trim();
    active = { field };
    found = true;
    if (!text) continue;
    if (field === 'point') fields.points = [...(fields.points ?? []), text];
    else if (field === 'quote') fields.quote = text;
    else fields[field] = text;
  }
  return found ? { ...fields, ...(active ? { active } : {}) } : null;
}

function scanJsonString(line: string, start: number): { raw: string; closed: boolean } {
  let index = start;
  while (index < line.length) {
    const char = line[index]!;
    if (char === '\\') { index += 2; continue; }
    if (char === '"') return { raw: line.slice(start, index), closed: true };
    index += 1;
  }
  return { raw: line.slice(start), closed: false };
}

/** 解码尚未闭合的 JSON 字符串片段：截掉转义中途的残尾，失败时退化为常见转义替换。 */
function decodeJsonFragment(raw: string): string {
  let body = raw;
  let slashes = 0;
  for (let index = body.length - 1; index >= 0 && body[index] === '\\'; index -= 1) slashes += 1;
  if (slashes % 2 === 1) body = body.slice(0, -1);
  body = body.replace(/\\u[0-9a-fA-F]{0,3}$/u, '');
  try {
    return JSON.parse(`"${body}"`) as string;
  } catch {
    return body.replace(/\\n/gu, '\n').replace(/\\t/gu, '\t').replace(/\\r/gu, '')
      .replace(/\\"/gu, '"').replace(/\\\\/gu, '\\');
  }
}
