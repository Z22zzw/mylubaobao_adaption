/**
 * 语音指挥鲁宝宝：只识别白名单句式，不开放自由对话。
 * 归一化去掉标点与空白、唤醒词（鲁宝宝 / 小鲁 / 学伴）与客套词后匹配：
 * - 回答<姓名>[的问题]
 * - 回答第 N 条提问（阿拉伯数字或中文数字 1–99）
 * - 回答举手的同学
 */

export type BotVoiceIntent =
  | { kind: 'name'; name: string }
  | { kind: 'index'; index: number }
  | { kind: 'raiser' }
  | { kind: 'none' };

export interface BotVoiceContext {
  questions: Array<{ id: string; sequence: number; authorName?: string; authorAvatar?: string }>;
  raises: Array<{ participantId: string; authorName: string }>;
}

export type BotVoiceResolution =
  | { kind: 'question'; questionId: string; label: string }
  | { kind: 'participant'; participantId: string; label: string }
  | { kind: 'ambiguous'; message: string }
  | { kind: 'none'; message: string };

const stripPattern = /[\s，。！？、,.!?；;：:"'“”‘’（）()【】\[\]《》<>~～—\-]/g;
const wakePattern = /^(?:鲁宝宝|鲁班宝宝|小鲁|学伴|宝宝)/;
const politePattern = /^(?:请|麻烦你?|帮我|帮忙|给我|你来|你去)/;
const chineseDigits: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function normalizeVoiceText(input: string): string {
  let text = String(input ?? '').replace(stripPattern, '').trim();
  let previous = '';
  while (text !== previous) {
    previous = text;
    text = text.replace(wakePattern, '').replace(politePattern, '');
  }
  return text;
}

function parseCount(raw: string): number | null {
  if (/^[0-9]{1,3}$/.test(raw)) {
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  const ten = raw.indexOf('十');
  if (ten >= 0) {
    const before = raw.slice(0, ten);
    const after = raw.slice(ten + 1);
    if (before.length > 1 || after.length > 1) return null;
    const tens = before ? chineseDigits[before] : 1;
    const ones = after ? chineseDigits[after] : 0;
    if (tens === undefined || ones === undefined) return null;
    const value = tens * 10 + ones;
    return value > 0 ? value : null;
  }
  if (raw.length === 1) return chineseDigits[raw] ?? null;
  return null;
}

export function parseBotVoiceCommand(input: string): BotVoiceIntent {
  const text = normalizeVoiceText(input);
  if (!text) return { kind: 'none' };
  if (/^回答举手(?:的)?(?:同学)?(?:的问题)?$/.test(text)) return { kind: 'raiser' };
  const index = /^回答第([0-9一二两三四五六七八九十]+)条(?:提问|问题)?$/.exec(text);
  if (index) {
    const value = parseCount(index[1]);
    return value === null ? { kind: 'none' } : { kind: 'index', index: value };
  }
  const named = /^回答(?:举手的)?(.+?)(?:的问题)?$/.exec(text);
  if (!named) return { kind: 'none' };
  const name = named[1].trim();
  if (!name || name.length > 24 || name.includes('举手') || name.includes('条') ||
      name.includes('问题') || name.includes('提问') || name.includes('一下') ||
      /^(?:的|吧|吗|呢|啊|这|那|刚才|我的|他的|她的|老师)/.test(name)) return { kind: 'none' };
  return { kind: 'name', name };
}

export function botVoiceIntentLabel(intent: BotVoiceIntent): string {
  switch (intent.kind) {
    case 'name': return `回答${intent.name}的问题`;
    case 'index': return `回答第 ${intent.index} 条提问`;
    case 'raiser': return '回答举手的同学';
    default: return '';
  }
}

/** 把解析出的意图落到具体提问或举手者；歧义与无匹配都只提示、不调用模型。 */
export function resolveBotVoiceCommand(intent: BotVoiceIntent, context: BotVoiceContext): BotVoiceResolution {
  if (intent.kind === 'none') {
    return { kind: 'none', message: '未匹配到提问，请说「回答张三的问题」「回答第 2 条提问」或「回答举手的同学」。' };
  }
  if (intent.kind === 'raiser') {
    if (!context.raises.length) return { kind: 'none', message: '当前没有同学举手。' };
    if (context.raises.length > 1) {
      return { kind: 'ambiguous', message: '匹配到多位举手同学，请点击举手列表里的「让鲁宝宝回答」选择。' };
    }
    const raiser = context.raises[0]!;
    return { kind: 'participant', participantId: raiser.participantId, label: `回答${raiser.authorName}的问题` };
  }
  if (intent.kind === 'index') {
    const question = context.questions.find(item => item.sequence === intent.index);
    if (!question) return { kind: 'none', message: `没有找到第 ${intent.index} 条提问。` };
    return { kind: 'question', questionId: question.id, label: `回答第 ${intent.index} 条提问` };
  }
  const name = intent.name;
  const namedRaisers = context.raises.filter(item => item.authorName.trim() === name);
  if (namedRaisers.length > 1) {
    return { kind: 'ambiguous', message: '匹配到多位同名同学，请点击举手列表里的「让鲁宝宝回答」选择。' };
  }
  const matches = context.questions.filter(item => (item.authorName ?? '').trim() === name);
  if (!matches.length) return { kind: 'none', message: `没有找到${name}的提问。` };
  // 同名但头像不同视为两位同学（重名歧义），不调用模型。
  const avatars = new Set(matches.map(item => item.authorAvatar ?? '').filter(Boolean));
  if (avatars.size > 1) {
    return { kind: 'ambiguous', message: '匹配到多位同名同学，请改说「回答第 N 条提问」或点击举手列表选择。' };
  }
  const latest = matches.reduce((best, item) => item.sequence > best.sequence ? item : best, matches[0]!);
  return { kind: 'question', questionId: latest.id, label: `回答${name}的问题` };
}
