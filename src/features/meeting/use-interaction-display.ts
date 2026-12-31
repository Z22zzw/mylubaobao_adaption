import { useEffect, useMemo, useRef, useState } from 'react';
import type { AvatarAsset } from '../../contracts/avatars.ts';
import { botDefaultName, type InteractionDisplay, type InteractionRaise, type VoiceCommandDisplay } from '../../contracts/interaction.ts';
import { interactionApi, meetingErrorText } from './meeting-api.ts';
import { adaptiveDelay } from './adaptive-poll.ts';
import { isRealtimeConnected, subscribeRealtime } from './realtime-client.ts';

/** 现场互动墙的单条发言：提问、心得，或鲁宝宝的独立发言（欢迎 / 回复 / 阶段小结 / 观点 / 提问）。 */
export interface WallEntry {
  id: string;
  kind: 'question' | 'reflection' | 'welcome' | 'reply' | 'summary' | 'share' | 'question';
  text: string;
  createdAt: number;
  authorName?: string;
  authorAvatar?: AvatarAsset;
  participantCount?: number;
  pinned: boolean;
  /** 鲁宝宝的独立发言或鲁宝宝主动提出的问题（与学生的发言区分，使用机器人头像）。 */
  bot?: boolean;
  /** 回复对应的提问 id；阶段小结与主动发文的 kind 没有。 */
  questionId?: string;
}

/**
 * 现场互动数据层：轮询 /interaction/display，整理成消费视图：
 * - chatFeed：聊天框主视图——最近的学生发言（提问/心得）与鲁宝宝发言按时间合并成单一时间流（旧 → 新）；
 * - hotQuestions：高频问题（置顶优先，其余按关注人数降序，最新在前兜底）；
 * - recentReflections：现场心得（置顶优先，其余最新在前）；
 * - botFeed：鲁宝宝独立发言（阶段小结 → 观点 → 提问 → 回复，同级最新在前）；
 * 同时保留 pinned/stream/total 兼容旧消费方。只负责数据与新增识别，布局由各端自行决定。
 */
export function useInteractionDisplay(meetingId: string) {
  const [display, setDisplay] = useState<InteractionDisplay | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const signature = useRef('');
  const known = useRef<Set<string>>(new Set());
  const firstLoad = useRef(true);
  const refreshRef = useRef<() => void>(() => {});

  // 应用一份展示数据：与上次相同则跳过，新增发言标记为 fresh。
  const apply = (next: InteractionDisplay) => {
    const key = JSON.stringify(next);
    if (key !== signature.current) {
      signature.current = key;
      // 聊天流与高频/心得分开启用上限（stream 可含未进前 8 / 心得展示上限的发言），新增识别并集覆盖聊天流，
      // 否则只有高频/心得侧的条目会带入场动画、聊天流里后补的发言直接出现。
      const items = [
        ...next.questions, ...next.reflections, ...(next.botMessages ?? []),
        ...(next.stream ?? []), ...(next.streamBotMessages ?? []),
      ];
      const added = firstLoad.current ? [] : items.filter(item => !known.current.has(item.id)).map(item => item.id);
      for (const item of items) known.current.add(item.id);
      firstLoad.current = false;
      setFresh(new Set(added));
      setDisplay(next);
    }
    setError('');
  };

  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function readOnce() {
      const controller = new AbortController();
      try {
        const next = await interactionApi.display(meetingId, controller.signal);
        if (alive) apply(next);
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') setError(meetingErrorText(cause, '暂时无法读取互动内容。'));
      }
    }
    async function refresh() {
      const started = performance.now();
      await readOnce();
      const rtt = performance.now() - started;
      const base = isRealtimeConnected(meetingId) ? 5_000 : 1_200;
      if (alive) timer = window.setTimeout(refresh, adaptiveDelay(base, rtt));
    }
    refreshRef.current = () => { if (alive) void readOnce(); };
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, reload]);

  // 实时推送：互动变化立即上墙；未连通时退回轮询兜底。
  useEffect(() => {
    return subscribeRealtime(meetingId, 'interaction', message => {
      if (message.display) apply(message.display);
      else refreshRef.current();
    });
  }, [meetingId]);

  const lists = useMemo(() => {
    if (!display) {
      return {
        pinned: [] as WallEntry[], stream: [] as WallEntry[], total: 0,
        questions: [] as WallEntry[], questionTotal: 0,
        hotQuestions: [] as WallEntry[], recentReflections: [] as WallEntry[], botFeed: [] as WallEntry[],
        chatFeed: [] as WallEntry[],
        chatTotal: 0,
        botTotal: 0,
        raises: [] as InteractionRaise[], raiseEnabled: false,
        voiceCommand: undefined as VoiceCommandDisplay | undefined,
      };
    }
    const toQuestion = (item: InteractionDisplay['questions'][number]): WallEntry => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
      createdAt: item.createdAt,
      pinned: item.pinned,
      ...(item.authorName ? { authorName: item.authorName } : {}),
      ...(item.authorAvatar ? { authorAvatar: item.authorAvatar } : {}),
      ...(item.participantCount !== undefined ? { participantCount: item.participantCount } : {}),
      ...(item.bot ? { bot: true } : {}),
    });
    const questions = display.questions.map(toQuestion);
    const reflections = display.reflections.map(toQuestion);
    const botMessages: WallEntry[] = (display.botMessages ?? []).map(item => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
      createdAt: item.createdAt,
      pinned: item.pinned === true,
      bot: true,
      authorName: item.authorName?.trim() || botDefaultName,
      ...(item.questionId ? { questionId: item.questionId } : {}),
    }));
    // 聊天框：优先用服务端下发的完整最近流（不受高频/心得上限影响），旧数据回退到提问+心得+鲁宝宝合并。
    const chatStudentSource = display.stream ?? [...display.questions, ...display.reflections];
    const chatStudents: WallEntry[] = chatStudentSource.map(item => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
      createdAt: item.createdAt,
      pinned: item.pinned,
      ...(item.authorName ? { authorName: item.authorName } : {}),
      ...(item.authorAvatar ? { authorAvatar: item.authorAvatar } : {}),
      ...(item.participantCount !== undefined ? { participantCount: item.participantCount } : {}),
    }));
    const chatBots: WallEntry[] = (display.streamBotMessages ?? display.botMessages ?? []).map(item => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
      createdAt: item.createdAt,
      pinned: item.pinned === true,
      bot: true,
      authorName: item.authorName?.trim() || botDefaultName,
      ...(item.questionId ? { questionId: item.questionId } : {}),
    }));
    const chatFeed = [...chatStudents, ...chatBots].sort((a, b) =>
      a.createdAt - b.createdAt || Number(a.bot === true) - Number(b.bot === true) || a.id.localeCompare(b.id));
    // 置顶区：提问置顶在前，心得置顶随后；保留给旧消费方。
    const pinned = [
      ...questions.filter(item => item.pinned),
      ...reflections.filter(item => item.pinned),
    ];
    const stream = [
      ...questions.filter(item => !item.pinned),
      ...reflections.filter(item => !item.pinned),
      ...botMessages,
    ].sort((a, b) => a.createdAt - b.createdAt);
    // 三套呈现排序：
    const hotQuestions = [...questions].sort((a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (b.participantCount ?? 1) - (a.participantCount ?? 1) ||
      b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const recentReflections = [...reflections].sort((a, b) =>
      Number(b.pinned) - Number(a.pinned) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const botFeed = [...botMessages].sort((a, b) =>
      botKindPriority(a.kind) - botKindPriority(b.kind) ||
      b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return {
      pinned, stream, total: pinned.length + stream.length,
      questions, questionTotal: display.questionTotal ?? questions.length, hotQuestions, recentReflections, botFeed, botTotal: botMessages.length, chatFeed,
      chatTotal: chatFeed.length,
      // 举手开关关闭时画布立即隐藏举手区（记录仍保留在服务端，重新开启后恢复展示）。
      raises: display.raiseEnabled ? (display.raises ?? []) : [],
      raiseEnabled: display.raiseEnabled === true,
      voiceCommand: display.voiceCommand,
    };
  }, [display]);

  return {
    loaded: !!display,
    error,
    retry: () => setReload(current => current + 1),
    fresh,
    ...lists,
  };
}

/** 鲁宝宝发言在互动墙的优先级：小结 → 观点 → 提问 → 欢迎/回复（同级按最新在前，新欢迎能即时进前 2 条）。 */
function botKindPriority(kind: WallEntry['kind']): number {
  if (kind === 'summary') return 0;
  if (kind === 'share') return 1;
  if (kind === 'question') return 2;
  return 3;
}

export type InteractionDisplayState = ReturnType<typeof useInteractionDisplay>;
