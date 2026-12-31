import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { InteractionMetrics, InteractionOnlineParticipant, InteractionRaise } from '../../contracts/interaction.ts';
import type { AvatarAsset } from '../../contracts/avatars.ts';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import { useInteractionDisplay } from './use-interaction-display.ts';
import './presence-board.css';

type PresencePerson = {
  id: string;
  name: string;
  avatar?: AvatarAsset;
  score: number;
  rate: number;
  raised: boolean;
  raisedAt: number;
  /** 在线名单原始次序（服务端已按互动率/最近活跃排序），用于同分稳定排序。 */
  order: number;
};

type RowFit = { count: number; hidden: number };
const emptyFit: RowFit = { count: 0, hidden: 0 };

function HandIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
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

/**
 * 合并在线名单与举手队列：举手者按举手时间升序（平铺行），
 * 其余按互动率（互动分）降序、同分保留服务端最近活跃次序（叠放行）。
 */
function buildPresencePeople(online: InteractionOnlineParticipant[], raises: InteractionRaise[]): PresencePerson[] {
  const raiseById = new Map(raises.map(item => [item.participantId, item]));
  const people: PresencePerson[] = online.map((person, index) => {
    const raise = raiseById.get(person.participantId);
    return {
      id: person.participantId,
      name: person.name,
      avatar: person.avatar,
      score: person.interactionScore ?? 0,
      rate: person.interactionRate ?? 0,
      raised: !!raise,
      raisedAt: raise?.raisedAt ?? 0,
      order: index,
    };
  });
  const seen = new Set(people.map(person => person.id));
  for (const raise of raises) {
    if (seen.has(raise.participantId)) continue;
    people.push({
      id: raise.participantId, name: raise.authorName, avatar: raise.authorAvatar,
      score: 0, rate: 0, raised: true, raisedAt: raise.raisedAt, order: people.length,
    });
  }
  people.sort((a, b) => {
    if (a.raised !== b.raised) return a.raised ? -1 : 1;
    if (a.raised && b.raised) return a.raisedAt - b.raisedAt || a.order - b.order;
    return b.rate - a.rate || b.score - a.score || a.order - b.order;
  });
  return people;
}

function PresenceItem({ person, measure = false }: { person: PresencePerson; measure?: boolean }) {
  return (
    <li className="presence-item" data-raised={person.raised || undefined}
      data-pp={measure ? '' : undefined} data-mid={measure ? person.id : undefined}>
      <span className="presence-avatar-wrap">
        <SpeakerAvatar name={person.name} asset={person.avatar} className="presence-avatar" />
        {person.raised && (
          <span className="presence-hand-badge" aria-hidden="true"><HandIcon /></span>
        )}
      </span>
      <span className="presence-name">{person.name}</span>
    </li>
  );
}

function PresenceMore({ hidden, measure = false }: { hidden: number; measure?: boolean }) {
  const shown = measure ? 99 : hidden;
  return (
    <li className="presence-item presence-item-more" data-more={measure ? '' : undefined}>
      <span className="presence-avatar-wrap">
        <span className="presence-avatar-more" aria-hidden="true">+{shown}</span>
      </span>
      <span className="presence-name">其余 {shown} 人</span>
    </li>
  );
}

/**
 * 单行横向队列：各自独立实测宽度（放不下时行尾显示 +N），不滚动不换行。
 * kind=raised 是举手平铺行（头像不重叠、互不遮挡）；kind=online 是在线叠放行。
 */
function PresenceRow({ kind, people, scaleKey }: { kind: 'raised' | 'online'; people: PresencePerson[]; scaleKey: number }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<RowFit>(emptyFit);
  const measureKey = useMemo(() => people.map(person =>
    `${person.id}:${person.name}:${person.raised ? 1 : 0}`).join('|'), [people]);

  const measure = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const style = getComputedStyle(body);
    const available = Math.max(0, body.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0'));
    if (available <= 0) return;
    const layer = body.querySelector<HTMLElement>(':scope > .presence-row-measure');
    if (!layer) return;
    const probes = Array.from(layer.querySelectorAll<HTMLElement>('[data-pp]'));
    if (!probes.length) {
      setFit(previous => previous.count === 0 && previous.hidden === 0 ? previous : emptyFit);
      return;
    }
    // 讲台画布整体有缩放，getBoundingClientRect 拿到的是缩放后的屏幕尺寸，需换算回布局像素再和可用宽度比较。
    const root = body.closest<HTMLElement>('.presence-board');
    const boardScale = root && root.offsetWidth > 0 ? root.getBoundingClientRect().width / root.offsetWidth : 1;
    const toLayout = (width: number) => (boardScale > 0 ? width / boardScale : width);
    const gap = toLayout(parseFloat(getComputedStyle(layer).columnGap || '0') || 0);
    const widths = probes.map(probe => toLayout(probe.getBoundingClientRect().width));
    const moreWidth = toLayout(layer.querySelector<HTMLElement>('[data-more]')?.getBoundingClientRect().width ?? 0);
    const rowWidth = (count: number) =>
      widths.slice(0, count).reduce((sum, width) => sum + width, 0) + gap * Math.max(0, count - 1);
    const total = people.length;
    let count = 0;
    for (let index = 0; index < total; index += 1) {
      const next = rowWidth(index + 1);
      if (next > available) break;
      count += 1;
    }
    if (count < total) {
      // 留出行尾「+N」的位置：从后往前减到名单与 +N 都能放下。
      while (count > 0 && rowWidth(count) + gap + moreWidth > available) count -= 1;
    }
    const hidden = total - count;
    setFit(previous => previous.count === count && previous.hidden === hidden ? previous : { count, hidden });
  }, [people.length]);

  useLayoutEffect(() => {
    measure();
    const body = bodyRef.current;
    if (!body || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(body);
    let alive = true;
    document.fonts?.ready.then(() => { if (alive) measure(); }).catch(() => undefined);
    return () => { alive = false; observer.disconnect(); };
  }, [measure, measureKey, scaleKey]);

  const visible = people.slice(0, fit.count);
  return (
    <div className={`presence-row presence-row-${kind}`} ref={bodyRef} data-row={kind}>
      <ol className={`presence-row-list presence-row-list-${kind} presence-row-measure`} aria-hidden="true">
        {people.map(person => <PresenceItem key={`m:${person.id}`} person={person} measure />)}
        <PresenceMore hidden={99} measure />
      </ol>
      {visible.length > 0 && (
        <ol className={`presence-row-list presence-row-list-${kind}`} aria-label={kind === 'raised' ? '举手同学' : '在线同学'}>
          {visible.map(person => <PresenceItem key={person.id} person={person} />)}
          {fit.hidden > 0 && <PresenceMore hidden={fit.hidden} />}
        </ol>
      )}
    </div>
  );
}

/**
 * 现场同学：举手同学单独一行横向平铺（不重叠）并做举手动画；在线同学另一行横向叠放、名字在头像下方。
 * 两行各自不滚动不换行，放不下在各自行尾显示「+N」；任何头像/光环/徽标/姓名都不超出模块容器。
 */
function PresenceBoardView({ people, onlineCount, raiseCount, loading, error, interactive }: {
  people: PresencePerson[];
  onlineCount: number;
  raiseCount: number;
  loading: boolean;
  error: string;
  interactive: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const raised = useMemo(() => people.filter(person => person.raised)
    .sort((a, b) => a.raisedAt - b.raisedAt || a.order - b.order), [people]);
  const online = useMemo(() => people.filter(person => !person.raised)
    .sort((a, b) => b.rate - a.rate || b.score - a.score || a.order - b.order), [people]);
  const [layout, setLayout] = useState<{ scale: number; hideOnline: boolean }>({ scale: 1, hideOnline: false });

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return undefined;
    const apply = () => {
      const board = body.closest<HTMLElement>('.presence-board');
      if (!board) return;
      const base = parseFloat(getComputedStyle(board).fontSize) || 16;
      const available = body.clientHeight - 2;
      const hasRaised = raised.length > 0;
      const hasOnline = online.length > 0;
      if (available <= 0 || (!hasRaised && !hasOnline)) {
        setLayout(previous => previous.scale === 1 && !previous.hideOnline ? previous : { scale: 1, hideOnline: false });
        return;
      }
      // 行高预算（em）：举手平铺行含安全边距约 4.85em，在线叠放行约 4.4em，行距 .14em。
      const raisedEm = 4.85;
      const onlineEm = 4.4;
      const gapEm = hasRaised && hasOnline ? .14 : 0;
      const naturalEm = (hasRaised ? raisedEm : 0) + (hasOnline ? onlineEm : 0) + gapEm;
      let scale = Math.min(1, available / (naturalEm * base));
      let hideOnline = false;
      if (scale < 0.5) {
        if (hasRaised && hasOnline) {
          // 两行都被压到过小：收起在线行（标题仍显示在线人数），优先保证举手头像与名字完整不裁剪。
          hideOnline = true;
          scale = Math.min(1, Math.max(0.3, available / (raisedEm * base)));
        } else {
          scale = Math.max(0.3, scale);
        }
      }
      setLayout(previous => Math.abs(previous.scale - scale) < 0.01 && previous.hideOnline === hideOnline
        ? previous : { scale, hideOnline });
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(apply);
    observer.observe(body);
    return () => observer.disconnect();
  }, [raised.length, online.length]);

  const emptyText = error && !people.length ? '在场名单暂不可用'
    : loading && !people.length ? '正在读取…' : '暂无在线同学';
  const showOnline = online.length > 0 && !layout.hideOnline;
  const hasRaised = raised.length > 0;
  return (
    <div className="presence-board" data-empty={people.length === 0 || undefined}
      data-two-rows={(hasRaised && showOnline) || undefined}
      role={interactive ? 'region' : undefined} aria-label={interactive ? '现场同学' : undefined}>
      <div className="presence-board-head">
        <span className="presence-board-title">
          <PeopleIcon />
          <span>现场同学</span>
        </span>
        {(onlineCount > 0 || raiseCount > 0) && (
          <span className="presence-board-count">
            <span>在线 {onlineCount}</span>
            {raiseCount > 0 && (
              <span className="presence-board-raise-count"><HandIcon />举手 {raiseCount}</span>
            )}
          </span>
        )}
        {error && people.length > 0 && (
          <span className="presence-board-warn" title={error}>举手名单暂不可用</span>
        )}
      </div>
      <div className="presence-board-body" ref={bodyRef}>
        {people.length === 0 ? (
          <p className="presence-board-empty">{emptyText}</p>
        ) : (
          <div className="presence-rows" data-rows={hasRaised && showOnline ? '2' : '1'}
            style={{ '--pp-scale': layout.scale } as CSSProperties}>
            {hasRaised && <PresenceRow kind="raised" people={raised} scaleKey={layout.scale} />}
            {showOnline && <PresenceRow kind="online" people={online} scaleKey={layout.scale} />}
          </div>
        )}
      </div>
    </div>
  );
}

function PresenceLive({ meetingId, phase, interactive, metrics }: {
  meetingId: string;
  phase?: MeetingPhase;
  interactive: boolean;
  metrics?: InteractionMetrics | null;
}) {
  const state = useInteractionDisplay(meetingId);
  const raises = useMemo(() => phase === 'ended' ? [] : state.raises, [phase, state.raises]);
  const online = metrics?.onlineParticipants;
  const people = useMemo(() => buildPresencePeople(online ?? [], raises), [online, raises]);
  const onlineCount = Math.max(metrics?.online ?? 0, people.length);
  return (
    <PresenceBoardView
      people={people}
      onlineCount={onlineCount}
      raiseCount={raises.length}
      loading={!state.loaded}
      error={state.error ? '举手名单暂不可用' : ''}
      interactive={interactive}
    />
  );
}

/**
 * 画布上的「现场同学」模块：在线同学叠放队列 + 举手平铺队列与动画。
 * 由控台「模块显示」开关控制；在线名单来自入口快照 metrics，举手队列来自互动展示流。
 */
export function PresenceBoard({ meetingId, phase, interactive = false, metrics }: {
  meetingId?: string;
  phase?: MeetingPhase;
  interactive?: boolean;
  metrics?: InteractionMetrics | null;
}) {
  if (meetingId) {
    return <PresenceLive meetingId={meetingId} phase={phase} interactive={interactive} metrics={metrics} />;
  }
  const people = buildPresencePeople(metrics?.onlineParticipants ?? [], []);
  return (
    <PresenceBoardView
      people={people}
      onlineCount={Math.max(metrics?.online ?? 0, people.length)}
      raiseCount={0}
      loading={false}
      error=""
      interactive={interactive}
    />
  );
}
