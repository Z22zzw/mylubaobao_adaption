import { useEffect, useState } from 'react';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import { useInteractionDisplay, type InteractionDisplayState, type WallEntry } from './use-interaction-display.ts';
import { useWallStream } from './use-wall-stream.ts';
import { useChatStream } from './use-chat-stream.ts';
import './interaction-wall.css';

export type InteractionWallMode = 'page' | 'window' | 'tight';

type Mention = { name: string; body: string };

/** 鲁宝宝回复问题时的开头 `@提问人` 单独取出，用蓝色提及片段渲染；其余原样保留。 */
function splitMention(text: string): Mention | null {
  const match = /^@([^\s@]+)\s+([\s\S]+)$/.exec(text.trim());
  return match ? { name: match[1]!, body: match[2]! } : null;
}

function PeopleIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19" />
      <circle cx="10" cy="8" r="3.2" />
      <path d="M20 19v-1.4a3.3 3.3 0 0 0-2.4-3.2M15.4 5.2a3 3 0 0 1 0 5.6" />
    </svg>
  );
}

function HeartIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z" />
    </svg>
  );
}

function isBotEntry(item: WallEntry) {
  return item.bot === true || item.kind === 'welcome' || item.kind === 'reply' || item.kind === 'summary' || item.kind === 'share';
}

function displayNameOf(item: WallEntry) {
  const trimmed = item.authorName?.trim();
  if (trimmed) return trimmed;
  return isBotEntry(item) ? '鲁宝宝' : '同学';
}

/** 正文：欢迎语与鲁宝宝回复的开头 `@某人` 高亮，其余保持原文。 */
function SpeechText({ item }: { item: WallEntry }) {
  if (item.kind === 'welcome') {
    const welcome = /^(欢迎)(@[^\s@]+?)(进入[\s\S]*)$/.exec(item.text.trim());
    if (welcome) {
      return <>
        <span className="wall-text">{welcome[1]}</span>
        <span className="wall-mention">{welcome[2]}</span>
        <span className="wall-text">{welcome[3]}</span>
      </>;
    }
  }
  const mention = item.kind === 'reply' ? splitMention(item.text) : null;
  if (!mention) return <span className="wall-text">{item.text}</span>;
  return (
    <>
      <span className="wall-mention">@{mention.name}</span>{' '}
      <span className="wall-text">{mention.body}</span>
    </>
  );
}

/** 计数胶囊：提问显示关注人数，心得显示点赞人数。 */
function CountChip({ count, kind }: { count: number; kind: 'question' | 'reflection' }) {
  const label = kind === 'reflection' ? `${count} 人点赞` : `${count} 人关注`;
  return (
    <span className={'wall-count' + (kind === 'reflection' ? ' wall-count-like' : '')} aria-label={label} title={label}>
      {kind === 'reflection' ? <HeartIcon /> : <PeopleIcon />}<span>{label}</span>
    </span>
  );
}

/**
 * 一条发言：学生与鲁宝宝共用同一套「头像 + 姓名胶囊 + 正文」层级，全部按时间排在同一条聊天流里；
 * 提问带关注人数，心得有点赞时带点赞人数，鲁宝宝只是其中一位普通发言人（不单独占分区）。
 */
function EntryRow({ item, variant, fresh, clamped = false }: {
  item: WallEntry; variant: 'column' | 'tight'; fresh: boolean; clamped?: boolean;
}) {
  const bot = isBotEntry(item);
  const author = displayNameOf(item);
  const count = item.kind === 'reflection'
    ? Math.max(0, item.participantCount ?? 0)
    : Math.max(1, item.participantCount ?? 1);
  const rowClass = 'wall-row' + (bot ? ' wall-row-bot' : '') + (fresh ? ' is-enter' : '') +
    (variant === 'tight' ? ' wall-row-tight' : '') + (clamped ? ' is-clamped' : '');
  return (
    <li className={rowClass} data-kind={item.kind} data-pinned={item.pinned || undefined}>
      <div className="wall-meta">
        <SpeakerAvatar name={author} kind={bot ? 'bot' : 'student'} asset={bot ? undefined : item.authorAvatar} className="wall-avatar" />
        <span className={'wall-name' + (bot ? ' wall-name-bot' : '')} title={author}>{author}</span>
        {item.pinned && <span className="wall-tag wall-tag-pin">置顶</span>}
        {bot && item.kind === 'welcome' && <span className="wall-tag wall-tag-welcome">欢迎</span>}
        {bot && item.kind === 'summary' && <span className="wall-tag wall-tag-summary">小结</span>}
        {bot && item.kind === 'share' && <span className="wall-tag wall-tag-opinion">观点</span>}
        {bot && item.kind === 'question' && <span className="wall-tag wall-tag-question">提问</span>}
        {clamped && <span className="wall-tag wall-tag-long">长文</span>}
        {!bot && item.kind === 'question' && <CountChip count={count} kind="question" />}
        {!bot && item.kind === 'reflection' && count > 0 && <CountChip count={count} kind="reflection" />}
      </div>
      <p className="wall-row-text"><SpeechText item={item} /></p>
    </li>
  );
}

function ErrorBox({ error, onRetry, interactive, inline = false }: {
  error: string; onRetry: () => void; interactive: boolean; inline?: boolean;
}) {
  return (
    <div className={'wall-error' + (inline ? ' wall-error-inline' : '')} role="alert">
      <span>{error}</span>
      {interactive && <button type="button" className="wall-retry" onClick={onRetry}>重试</button>}
    </div>
  );
}

/** 学生端同一窗口：鲁宝宝通常在 10 秒内给出回复，超时不再显示「正在想…」。 */
const AWAITING_MS = 10_000;

/**
 * 最新一条学生提问还没等到鲁宝宝回复时返回该条（仅在鲁宝宝已启用、本场已有鲁宝宝发言时判断），
 * 用于在消息流末尾显示「正在想…」气泡；已回复、已超时或最后一条不是提问时返回 null。
 */
function awaitingQuestion(feed: WallEntry[], now: number): WallEntry | null {
  let botActive = false;
  const answered = new Set<string>();
  for (const item of feed) {
    if (!item.bot) continue;
    botActive = true;
    if (item.questionId) answered.add(item.questionId);
  }
  if (!botActive) return null;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const item = feed[index]!;
    if (item.bot) continue;
    if (item.kind !== 'question' || answered.has(item.id)) return null;
    return now - item.createdAt < AWAITING_MS ? item : null;
  }
  return null;
}

/** 鲁宝宝回复生成中的临时行：与鲁宝宝普通发言同壳（头像 + 姓名胶囊），正文位显示三点脉动。 */
function TypingRow() {
  return (
    <li className="wall-row wall-row-bot wall-row-typing is-enter" aria-label="鲁宝宝正在想">
      <div className="wall-meta">
        <SpeakerAvatar name="鲁宝宝" kind="bot" className="wall-avatar" />
        <span className="wall-name wall-name-bot">鲁宝宝</span>
      </div>
      <div className="wall-typing-line">
        <span className="wall-typing-dots" aria-hidden="true"><i /><i /><i /></span>
        <span>正在想…</span>
      </div>
    </li>
  );
}

/**
 * 现场互动 = 一个聊天框：提问、心得与鲁宝宝的欢迎/回答按时间合成同一条消息流，
 * 不再拆成「高频问题 / 现场心得 / 鲁宝宝」分区；内容按整条消息流式滚动（不省略、不裁半行）。
 * - page / window：完整聊天流（最近 120 条），原生滚动区连续累积；新消息追加在底部并自动跟随，
 *   短内容平滑滚到底，长回复 / 积压按阅读速度匀速滚完再停底；用户上翻时暂停跟随并提示「N 条新消息」；
 * - tight：标准方案右侧整卡只露最近 2 条，其余汇总到总数。
 */
function ChatStream({ state, interactive, mode }: {
  state: InteractionDisplayState; interactive: boolean; mode: InteractionWallMode;
}) {
  const { loaded, error, retry, fresh, chatFeed, chatTotal } = state;
  const active = loaded && chatTotal > 0;
  const stream = useChatStream({
    ids: chatFeed.map(item => item.id).join('|'),
    signature: `${loaded}:${mode}:${chatFeed.map(item => `${item.id}:${item.text.length}`).join('|')}`,
    enabled: mode !== 'tight' && active,
  });

  // 鲁宝宝「正在想…」：超时窗口到点后触发一次重渲染，让提示按 10 秒窗口自然消失。
  const [typingTick, setTypingTick] = useState(0);
  const awaiting = mode === 'tight' ? null : awaitingQuestion(chatFeed, Date.now());
  const awaitingId = awaiting?.id ?? '';
  const awaitingAt = awaiting?.createdAt ?? 0;
  useEffect(() => {
    if (!awaitingId) return;
    const remaining = awaitingAt + AWAITING_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setTypingTick(tick => tick + 1), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [awaitingId, awaitingAt, typingTick]);

  if (!loaded && !error) return <div className="wall-state" role="status"><p>正在读取现场互动…</p></div>;
  if (!loaded && error) return <ErrorBox error={error} onRetry={retry} interactive={interactive} />;

  const visible = mode === 'tight' ? chatFeed.slice(-2) : chatFeed;
  return (
    <>
      <header className={'wall-head ' + (mode === 'tight' ? 'wall-head-tight' : 'wall-head-chat')}>
        <span className="wall-title">现场互动</span>
        {chatTotal > 0 && (
          <span className="wall-total" aria-label={`共 ${chatTotal} 条`}>{chatTotal} 条</span>
        )}
      </header>
      {loaded && chatTotal === 0 && (
        <div className="wall-state"><p className="wall-empty-title">还没有发言，手机扫码即可参与</p></div>
      )}
      {loaded && chatTotal > 0 && (
        <div className={'wall-chat' + (mode === 'tight' ? ' wall-chat-tight' : '')}>
          <div className="wall-chat-scroll" ref={stream.scrollRef}>
            <ol className="wall-chat-list" aria-label="现场互动消息流">
              {visible.map(item => (
                <EntryRow key={item.id} item={item} variant={mode === 'tight' ? 'tight' : 'column'}
                  fresh={fresh.has(item.id)} clamped={mode === 'tight'} />
              ))}
              {awaiting && <TypingRow />}
            </ol>
          </div>
          {stream.pending > 0 && (
            <button type="button" className="wall-chat-new" onClick={stream.jumpToLatest}>
              {stream.pending} 条新消息 ↓
            </button>
          )}
        </div>
      )}
      {mode === 'tight' && loaded && chatTotal > 0 && (
        <p className="wall-tight-foot">共 {chatTotal} 条 · 更多见互动页</p>
      )}
      {loaded && error && <ErrorBox error={error} onRetry={retry} interactive={interactive} inline />}
    </>
  );
}

/**
 * 高频问题条：讲台展示区顶部的紧凑榜单（置顶优先、关注人数降序，最多 8 条；window 只露前 4 条）。
 * 学生提问与鲁宝宝主动提出的问题同榜；新问题随轮询自动出现并高亮，置顶项始终排在最前。
 */
function HotQuestions({ questions, total, mode, fresh }: {
  questions: WallEntry[]; total: number; mode: InteractionWallMode; fresh: Set<string>;
}) {
  // 问题正文已与聊天正文同号同字重，window 高度固定时露 3 条避免挤压聊天流。
  const limit = mode === 'page' ? 8 : 3;
  const items = questions.slice(0, limit);
  // 只有两条及以内时直接静态铺开（放宽 40% 限高），不循环滚动，避免上下翻滚。
  const staticList = items.length <= 2;
  const authorOf = (item: WallEntry) => item.authorName?.trim() || (item.bot === true ? '鲁宝宝' : '同学');
  const stream = useWallStream<HTMLOListElement>({
    signature: `${mode}:${items.map(item => `${item.id}:${authorOf(item)}:${item.text.length}`).join('|')}`,
    bodySelector: '.wall-hot-text',
    enabled: items.length > 0 && !staticList,
    loop: !staticList,
  });
  if (!items.length) return null;
  return (
    <section className={'wall-hot' + (staticList ? ' is-static' : '')} aria-label="高频问题">
      <header className="wall-hot-head">
        <span className="wall-hot-title">高频问题</span>
        <span className="wall-total" aria-label={`共 ${total} 个高频问题`}>{total} 个</span>
      </header>
      <div className="wall-hot-view" ref={stream.viewRef}>
        <ol className="wall-hot-list" ref={stream.trackRef} style={stream.style}>
          {items.map((item, index) => {
            const bot = item.bot === true;
            const author = authorOf(item);
            const count = Math.max(1, item.participantCount ?? 1);
            return (
              <li key={item.id} className={'wall-hot-item' + (fresh.has(item.id) ? ' is-enter' : '')}
                data-pinned={item.pinned || undefined}>
                <span className="wall-hot-rank" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                <SpeakerAvatar name={author} kind={bot ? 'bot' : 'student'} asset={bot ? undefined : item.authorAvatar} className="wall-hot-avatar" />
                <span className={'wall-hot-name' + (bot ? ' wall-name-bot' : '')} title={author}>{author}</span>
                <span className="wall-hot-text" title={item.text}>{item.text}</span>
                {item.pinned && <span className="wall-tag wall-tag-pin">置顶</span>}
                <span className="wall-hot-meta">{bot ? '鲁宝宝提问' : `${count} 人关注`}</span>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

/**
 * 讲台 / 画布上的现场互动：统一为一个聊天框，顶部保留高频问题榜单。
 * page（互动单页）与 window（画布节点）显示高频问题条 + 完整消息流并可滚动跟随；
 * tight（标准方案右侧整卡）只露最近 2 条 + 汇总行。
 */
export function InteractionWall({ meetingId, interactive = false, phase, mode = 'window' }: {
  meetingId: string;
  interactive?: boolean;
  phase?: MeetingPhase;
  mode?: InteractionWallMode;
}) {
  const state = useInteractionDisplay(meetingId);
  return (
    <div className={`wall-board wall-${mode}`} data-mode={mode} data-phase={phase}
      role={interactive ? 'region' : undefined} aria-label={interactive ? '现场互动' : undefined}>
      {mode !== 'tight' && <HotQuestions questions={state.questions} total={state.questionTotal} mode={mode} fresh={state.fresh} />}
      <ChatStream state={state} interactive={interactive} mode={mode} />
    </div>
  );
}
