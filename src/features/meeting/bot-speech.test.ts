import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BOT_SPEECH_DURATION_MS, BOT_SPEECH_MAX_QUEUE, BOT_SPEECH_TIGHT_WINDOW_MS,
  botSpeechLabel, botSpeechNewItems, enqueueBotSpeech, latestTightBotSpeech,
} from './bot-speech.ts';
import type { WallEntry } from './use-interaction-display.ts';

const entry = (id: string, kind: WallEntry['kind'], createdAt: number, extra: Partial<WallEntry> = {}): WallEntry => ({
  id, kind, text: `text-${id}`, createdAt, pinned: false, bot: true, authorName: '鲁宝宝', ...extra,
});

test('默认参数符合决策：展示 12 秒、队列 2 条、TightWall 窗口 60 秒', () => {
  assert.equal(BOT_SPEECH_DURATION_MS, 12_000);
  assert.equal(BOT_SPEECH_MAX_QUEUE, 2);
  assert.equal(BOT_SPEECH_TIGHT_WINDOW_MS, 60_000);
});

test('类型标签：回复=回应、小结、观点、提问', () => {
  assert.equal(botSpeechLabel('reply'), '回应');
  assert.equal(botSpeechLabel('summary'), '小结');
  assert.equal(botSpeechLabel('share'), '观点');
  assert.equal(botSpeechLabel('question'), '提问');
});

test('新发言筛选：只取鲁宝宝四类发言、按时间升序、已见 id 不重复', () => {
  const known = new Set(['a', 'student-q']);
  const entries: WallEntry[] = [
    entry('c', 'summary', 300),
    entry('a', 'reply', 100),
    entry('student-q', 'question', 150, { bot: undefined, authorName: '张三' }),
    entry('d', 'question', 200),
    entry('b', 'share', 100),
  ];
  const fresh = botSpeechNewItems(known, entries);
  assert.deepEqual(fresh.map(item => item.id), ['b', 'd', 'c']);
});

test('队列上限 2：满队时保留正在播报的一条，用最新一条替换等待中的旧条，且不重复入队', () => {
  const a = entry('a', 'summary', 1);
  const b = entry('b', 'share', 2);
  const c = entry('c', 'question', 3);
  const d = entry('d', 'reply', 4);
  let queue: WallEntry[] = [];
  queue = enqueueBotSpeech(queue, a);
  queue = enqueueBotSpeech(queue, a);
  assert.deepEqual(queue.map(item => item.id), ['a'], '同一条不重复入队');
  queue = enqueueBotSpeech(queue, b);
  assert.deepEqual(queue.map(item => item.id), ['a', 'b']);
  queue = enqueueBotSpeech(queue, c);
  assert.deepEqual(queue.map(item => item.id), ['a', 'c'], '保留正在播报的 a，等待位换成最新的 c');
  queue = enqueueBotSpeech(queue, d);
  assert.deepEqual(queue.map(item => item.id), ['a', 'd']);
});

test('TightWall 60 秒优先：仅最新一条鲁宝宝发言为小结/观点/提问且在窗口内时才返回', () => {
  const now = 1_000_000;
  const questions = [entry('q1', 'question', now - 120_000, { bot: undefined })];

  // 最新为 30 秒内的小结 → 优先展示。
  const summary = entry('s1', 'summary', now - 30_000);
  assert.equal(latestTightBotSpeech([...questions, summary], now)?.id, 's1');

  // 超出 60 秒窗口 → 不优先。
  const old = entry('s2', 'summary', now - BOT_SPEECH_TIGHT_WINDOW_MS - 1);
  assert.equal(latestTightBotSpeech([...questions, old], now), undefined);

  // 最新一条是普通回复（reply）→ 不抢「最高赞问题」，即使更早有小结合格。
  const latestReply = entry('r1', 'reply', now - 5_000);
  const earlierSummary = entry('s3', 'summary', now - 20_000);
  assert.equal(latestTightBotSpeech([...questions, earlierSummary, latestReply], now), undefined);

  // 观点 / 提问同样合格。
  assert.equal(latestTightBotSpeech([questions[0]!, entry('p1', 'share', now - 1_000)], now)?.id, 'p1');
  assert.equal(latestTightBotSpeech([questions[0]!, entry('p2', 'question', now - 1_000)], now)?.id, 'p2');

  // 学生提问不参与（bot !== true）。
  const studentNew = entry('stu', 'question', now - 500, { bot: undefined });
  assert.equal(latestTightBotSpeech([questions[0]!, studentNew], now), undefined);
});

test('入场欢迎不触发浮层播报：不在播报白名单，新发言筛选忽略欢迎条目', () => {
  const entries: WallEntry[] = [
    entry('w', 'welcome', 50),
    entry('r', 'reply', 100),
  ];
  assert.deepEqual(botSpeechNewItems(new Set(), entries).map(item => item.id), ['r'], '欢迎条目被过滤');
  const latestWelcome: WallEntry[] = [
    entry('s', 'summary', 100),
    entry('w2', 'welcome', 900),
  ];
  assert.equal(latestTightBotSpeech(latestWelcome, 1_000), undefined, '欢迎不算小结/观点/提问，不抢画布');
});
