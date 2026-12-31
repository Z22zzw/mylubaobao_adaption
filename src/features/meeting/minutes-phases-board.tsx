import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MeetingPhase as MeetingStatus } from '../../contracts/meeting.ts';
import { minutesPhaseRange, type MinutesDraft, type MinutesPhase, type MinutesStream, type MinutesSummary, type MinutesView } from '../../contracts/meeting-minutes.ts';
import { minutesEmptyText } from './minutes-board-text.ts';
import './minutes-phases-board.css';

type Compact = 'full' | 'conclusion' | 'title';
type Density = 'normal' | 'long';
type HeadMode = 'full' | 'title' | 'none';
/** 实时草稿按可用高度降级：完整 → 要点单行且最多 2 条 → 只留标题行 → 让位隐藏。 */
type DraftFit = 'full' | 'compact' | 'title' | 'none';
const draftFits: readonly DraftFit[] = ['full', 'compact', 'title', 'none'];
/** 系统警示行按可用高度降级：完整换行 → 单行省略 → 让位隐藏，绝不半行裁切。 */
type WarnFit = 'full' | 'single' | 'none';

type PhaseFit = {
  count: number;
  compact: Compact;
  density: Density;
  head: HeadMode;
  draft: DraftFit;
  warn: WarnFit;
  pending: boolean;
};

const defaultFit: PhaseFit = { count: 0, compact: 'full', density: 'normal', head: 'none', draft: 'full', warn: 'full', pending: true };

/** 流式光标：标在模型正在输出的字段末尾。 */
function Caret() {
  return <span className="mph-caret" aria-hidden="true" />;
}

function PhaseItem({ phase, latest = false, measure = false }: {
  phase: MinutesPhase; latest?: boolean; measure?: boolean;
}) {
  const points = phase.points ?? [];
  return (
    <li className={'mph-phase' + (latest ? ' is-latest' : '')}
      data-pid={measure ? phase.sequence : undefined}
      data-sequence={phase.sequence}>
      <div className="mph-head">
        <span className="mph-seq" aria-hidden="true">{String(phase.sequence).padStart(2, '0')}</span>
        <h4 className="mph-title">{phase.title}</h4>
        <time className="mph-range">{minutesPhaseRange(phase)}</time>
      </div>
      <p className="mph-conclusion">{phase.conclusion}</p>
      {points.length > 0 && (
        <ul className="mph-points">
          {points.map((point, index) => (
            <li key={index}>
              <span className="mph-point-at">{point.at}</span>
              <span className="mph-point-text">{point.text}</span>
            </li>
          ))}
        </ul>
      )}
      {phase.quote && (
        <blockquote className="mph-quote">
          <span>{phase.quote}</span>
          {phase.quoteAt && <cite>{phase.quoteAt}</cite>}
        </blockquote>
      )}
    </li>
  );
}

/** 当前段实时草稿：与正式阶段同一排版流，生成中字段逐字上屏，底部「实时整理」小标签 + 原地刷新内容。 */
function DraftItem({ draft, stream, now, measure = false, fit = 'full', quiet = false }: {
  draft?: MinutesDraft | null; stream?: MinutesStream; now: number; measure?: boolean; fit?: DraftFit; quiet?: boolean;
}) {
  const age = draft ? Math.max(0, Math.floor((now - draft.updatedAt) / 1_000)) : 0;
  const updating = !!draft?.updating || !!stream;
  const ageText = updating ? '正在更新…' : quiet ? '本段暂无新要点' : age < 5 ? '刚刚更新' : `${age} 秒前更新`;
  const active = stream?.active?.field;
  const title = (stream?.title ?? '').trim() || draft?.title || '正在整理这段讲解';
  const conclusion = (stream?.conclusion ?? '').trim() || draft?.conclusion || '';
  const livePoints = (stream?.points ?? []).map(point => point.trim()).filter(Boolean);
  const points = livePoints.length ? livePoints : (draft?.points ?? []);
  const quote = (stream?.quote ?? '').trim() || draft?.quote?.text || '';
  const quoteAt = draft?.quote?.at;
  return (
    <li className="mph-phase mph-draft" data-fit={fit} data-draft-probe={measure ? fit : undefined}>
      <div className="mph-head">
        <span className="mph-draft-tag">实时总结</span>
        <h4 className="mph-title">{title}{active === 'title' && <Caret />}</h4>
        <span className="mph-draft-age">{ageText}</span>
      </div>
      {conclusion && (
        <p className="mph-conclusion mph-draft-conclusion">
          {conclusion}{active === 'conclusion' && <Caret />}
        </p>
      )}
      {points.length > 0 && (
        <ul className="mph-points mph-draft-points">
          {points.map((point, index) => (
            <li key={index}>
              <span className="mph-point-text">
                {point}{active === 'point' && index === points.length - 1 && <Caret />}
              </span>
            </li>
          ))}
        </ul>
      )}
      {quote && (
        <blockquote className="mph-quote">
          <span>{quote}{active === 'quote' && <Caret />}</span>
          {quoteAt && <cite>{quoteAt}</cite>}
        </blockquote>
      )}
    </li>
  );
}

/** 课中状态行：轻量三点动效，只提示仍在整理下一段，不伪造任何进度。 */
function PendingRow({ measure = false, hasDraft = false }: { measure?: boolean; hasDraft?: boolean }) {
  return (
    <p className="mph-pending" data-pending-probe={measure ? '' : undefined}>
      <span className="ms-tl-dots" aria-hidden="true"><i /><i /><i /></span>
      <span>{hasDraft ? '正在更新本段要点…' : '正在整理刚才的讲解…'}</span>
    </p>
  );
}

/**
 * 课堂纪要的「眉题」：标题、导语与核心要点。只在讲台整屏与展开层呈现（小节点不占空间），
 * 有流式增量时优先显示正在生成的字段；标题模式只保留标题，供高度不足时降级。
 */
function SummaryHeadBlock({ narrative, stream, mode = 'full', measure = false }: {
  narrative?: MinutesSummary; stream?: MinutesStream; mode?: 'full' | 'title'; measure?: boolean;
}) {
  const streamTitle = (stream?.title ?? '').trim();
  const streamDeck = (stream?.standfirst ?? '').trim();
  const livePoints = (stream?.points ?? []).map(point => point.trim()).filter(Boolean);
  const title = streamTitle || (narrative?.title?.trim() ?? '');
  const deck = streamDeck || ((narrative?.standfirst || narrative?.overview || '').trim());
  const committed = (narrative?.keyPoints ?? []).map(point => point.trim()).filter(Boolean).slice(0, 3);
  const points = livePoints.length ? livePoints.slice(0, 3) : committed;
  if (!title && !deck && !points.length) return null;
  const active = stream?.active?.field;
  return (
    <section className="mph-summary" {...(measure ? { 'data-head-probe': mode } : {})}>
      {title && (
        <h3 className="mph-summary-title">
          {title}{mode === 'full' && active === 'title' && <Caret />}
        </h3>
      )}
      {mode === 'full' && deck && (
        <p className="mph-summary-deck">
          {deck}{active === 'standfirst' && <Caret />}
        </p>
      )}
      {mode === 'full' && points.length > 0 && (
        <ol className="mph-summary-points" aria-label="核心要点">
          {points.map((point, index) => (
            <li key={index}>
              {point}{active === 'point' && index === points.length - 1 && <Caret />}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * 课中「课堂纪要」：阶段列表（阶段号 + 标题 + 时间范围 + 一句结论 + 要点 + 可选原话）
 * + 当前段实时草稿 + 底部单行最近定稿字幕。不滚动、不切半行：放不下的旧阶段直接舍去，
 * 窄节点依次退到仅结论、仅标题；眉题只在 expanded（讲台整屏 / 展开层）出现且仅用剩余高度。
 */
export function MinutesPhasesBoard({ view, interactive = false, expanded = false, phase, recording = true }: {
  view: MinutesView;
  interactive?: boolean;
  expanded?: boolean;
  phase?: MeetingStatus;
  recording?: boolean;
}) {
  const phases = view.phases ?? [];
  const draft = view.draft;
  const draftStream = view.stream?.draft;
  const headStream = view.stream?.head;
  const narrative = view.narrative;
  // 只有讲台整屏 / 展开层承载眉题；画布与手机小节点只保留阶段脉络与实时草稿。
  const showHead = expanded && (!!narrative || !!headStream);
  const hasDraft = !!draft || !!draftStream;
  const liveText = (view.liveText ?? '').trim();
  const showLive = recording && !!liveText;
  // 服务端只在实时纪要请求真正在途时标记 pending；已有草稿时提示不遮挡、不阻挡内容。
  const pending = view.pending === true && phase === 'running';
  const liveStatus = view.liveStatus;
  const running = phase === 'running';
  const warnTone = liveStatus?.state === 'silent' ? 'silent'
    : liveStatus?.state === 'retrying' ? 'retrying' : 'error';
  const warnText = running && !pending && liveStatus?.state === 'silent'
    ? `已 ${liveStatus.silentSeconds ?? 0} 秒未识别到新字幕，请检查麦克风或语音识别`
    : running && !pending && (liveStatus?.state === 'retrying' || liveStatus?.state === 'error')
      ? liveStatus.state === 'retrying'
        ? `整理暂时失败，正在自动重试${liveStatus.lastError ? `：${liveStatus.lastError}` : ''}`
        : `整理暂时失败${liveStatus.lastError ? `：${liveStatus.lastError}` : ''}`
      : '';
  const emptyText = minutesEmptyText(liveStatus, running);
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!draft) return undefined;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [draft?.updatedAt]);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<PhaseFit>(defaultFit);

  const streamKey = (stream: MinutesStream | undefined) => stream
    ? [stream.runId, stream.active?.field ?? '', stream.title ?? '', stream.standfirst ?? '',
      stream.conclusion ?? '', (stream.points ?? []).join('|'), stream.quote ?? ''].join('\u0001')
    : '';
  const measureKey = useMemo(() => [
    phases.map(item => [item.sequence, item.startMs, item.endMs, item.title, item.conclusion, item.points?.length ?? 0, item.quote ?? ''].join('\u0001')).join('\u0002'),
    draft ? [draft.title, draft.conclusion, draft.points.join('|'), draft.quote?.text ?? '', draft.updating ? '1' : '0'].join('\u0001') : '',
    streamKey(draftStream),
    narrative ? [narrative.title ?? '', narrative.standfirst ?? '', narrative.overview ?? '', (narrative.keyPoints ?? []).join('|')].join('\u0001') : '',
    streamKey(headStream),
    showHead ? '1' : '0',
    // 底部实时字幕是独立页脚，文本逐字变化不影响内容区可用高度，不参与内容测量重算。
    showLive ? '1' : '0',
    pending ? '1' : '0',
    warnText,
    phase ?? '',
    recording ? '1' : '0',
  ].join('\u0003'), [phases, draft, draftStream, narrative, headStream, showHead, showLive, pending, warnText, phase, recording]);

  const measure = useCallback(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!root || !body || !content) return;
    // 只按内容区实际可用高度求解：页脚字幕固定占位不参与内容流，内容与字幕互不挤压。
    const height = content.clientHeight;
    if (height <= 0) {
      // 内容区被压到 0 高（节点极矮）：清空内容而不是保留旧档位溢出错位。
      setFit(previous => previous.count === 0 && previous.draft === 'none' && previous.warn === 'none' &&
        !previous.pending && previous.head === 'none' ? previous : {
        ...defaultFit, head: 'none', draft: 'none', warn: 'none', pending: false,
      });
      return;
    }
    const layer = body.querySelector<HTMLElement>(':scope > .mph-measure');
    if (!layer) return;
    // 先回到中性档再量所有探针：上一轮 fit 的 compact/density 会改变阶段与间距高度，
    // 若在旧状态下量草稿/警示，会把「已折叠的高度」误当作完整高度，导致切换后再次溢出。
    root.dataset.compact = 'full';
    root.dataset.density = 'normal';
    const gap = Number.parseFloat(getComputedStyle(layer).rowGap) || 0;
    const phaseNodes = Array.from(layer.querySelectorAll<HTMLElement>('[data-pid]'));
    const pendingProbe = layer.querySelector<HTMLElement>('[data-pending-probe]');
    const warnProbe = layer.querySelector<HTMLElement>('[data-warn-probe="full"]');
    const warnSingleProbe = layer.querySelector<HTMLElement>('[data-warn-probe="single"]');
    const headFullProbe = layer.querySelector<HTMLElement>('[data-head-probe="full"]');
    const headTitleProbe = layer.querySelector<HTMLElement>('[data-head-probe="title"]');
    const pendingH = pendingProbe ? pendingProbe.offsetHeight : 0;
    const warnFullH = warnProbe ? warnProbe.offsetHeight : 0;
    const warnSingleH = warnSingleProbe ? warnSingleProbe.offsetHeight : 0;
    const headFullH = headFullProbe ? headFullProbe.offsetHeight : 0;
    const headTitleH = headTitleProbe ? headTitleProbe.offsetHeight : 0;
    // 草稿三档探针分别量高；none 为让位隐藏（0 高），不再强制留一个必然溢出的最低档。
    const draftHeights: Record<DraftFit, number> = { full: 0, compact: 0, title: 0, none: 0 };
    for (const probe of Array.from(layer.querySelectorAll<HTMLElement>('[data-draft-probe]'))) {
      const key = probe.dataset.draftProbe as DraftFit;
      if (key in draftHeights) draftHeights[key] = probe.offsetHeight;
    }
    const total = phases.length;

    const partsFor = (count: number, heights: number[], headH: number, draftH: number,
      warnMode: WarnFit = 'full', pendingShown = true) => {
      const parts: number[] = [];
      if (headH > 0) parts.push(headH);
      for (let index = total - count; index < total; index += 1) parts.push(heights[index] ?? 0);
      if (draftH > 0) parts.push(draftH);
      if (pending && pendingShown) parts.push(pendingH);
      if (warnText && warnMode !== 'none') parts.push(warnMode === 'single' ? warnSingleH : warnFullH);
      return parts;
    };
    const needed = (parts: number[]) => parts.reduce((sum, value) => sum + value, 0) + gap * Math.max(0, parts.length - 1);
    const solve = (heights: number[], headH: number) => {
      // 阶段可以从 0 开始让位：宁可只显示当前草稿/警示，也不让最底部一行被裁成半行。
      for (let count = total; count >= 0; count -= 1) {
        if (needed(partsFor(count, heights, headH, hasDraft ? draftHeights.full : 0)) <= height) return { count };
      }
      return { count: -1 };
    };
    const readHeights = () => phaseNodes.map(node => node.offsetHeight);

    let compact: Compact = 'full';
    let density: Density = 'normal';
    // 阶段优先：先按原规则把能放下的阶段排满，再拿剩余高度决定草稿、警示与眉题级别。
    // total=0 时不跑阶段求解，但草稿仍要在下方单独参与适配，避免只剩实时总结时溢出。
    let result = total ? solve(readHeights(), 0) : { count: 0 };
    if (total && result.count < 0) {
      density = 'long';
      root.dataset.density = 'long';
      result = solve(readHeights(), 0);
    }
    if (total && result.count < 0) {
      compact = 'conclusion';
      root.dataset.compact = 'conclusion';
      result = solve(readHeights(), 0);
    }
    if (total && result.count < 0) {
      compact = 'title';
      root.dataset.compact = 'title';
      result = solve(readHeights(), 0);
    }
    if (total && result.count < 0) result = { count: 0 };

    const stageHeights = total ? readHeights() : [];
    const fits = (count: number, draftH: number, warnMode: WarnFit, pendingShown: boolean) =>
      needed(partsFor(count, stageHeights, 0, draftH, warnMode, pendingShown)) <= height;
    const pickDraft = (warnMode: WarnFit, pendingShown: boolean): DraftFit | null =>
      draftFits.find(level => fits(result.count, hasDraft ? draftHeights[level] : 0, warnMode, pendingShown)) ?? null;

    // 警示与草稿/整理中行的取舍：警示完整优先；放不下时警示退到单行省略再隐藏，草稿按省出的高度重新取最高可用档。
    let warnFit: WarnFit = warnText ? 'full' : 'none';
    let pendingShown = pending;
    let draftFit: DraftFit = 'full';
    if (warnText) {
      const level = pickDraft('full', pendingShown);
      if (level !== null) {
        draftFit = level;
      } else {
        warnFit = fits(result.count, 0, 'single', pendingShown) ? 'single' : 'none';
        draftFit = pickDraft(warnFit, pendingShown) ?? 'none';
      }
    } else if (pending) {
      const level = pickDraft('full', true);
      if (level !== null) {
        draftFit = level;
      } else {
        pendingShown = false;
        draftFit = pickDraft('full', false) ?? 'none';
      }
    } else {
      draftFit = pickDraft('full', false) ?? 'none';
    }
    let head: HeadMode = 'none';
    if (showHead) {
      const blockH = hasDraft ? draftHeights[draftFit] : 0;
      const fitsWith = (headH: number) => headH > 0 && needed(partsFor(result.count, stageHeights, headH, blockH, warnFit, pendingShown)) <= height;
      if (fitsWith(headFullH)) head = 'full';
      else if (fitsWith(headTitleH)) head = 'title';
    }
    const next: PhaseFit = { ...result, compact, density, head, draft: draftFit, warn: warnFit, pending: pendingShown };
    setFit(previous => previous.count === next.count && previous.compact === next.compact &&
      previous.density === next.density && previous.head === next.head && previous.draft === next.draft &&
      previous.warn === next.warn && previous.pending === next.pending ? previous : next);
  }, [phases, draft, draftStream, narrative, headStream, showHead, showLive, pending, warnText, phase, recording]);

  useLayoutEffect(() => {
    measure();
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    let alive = true;
    document.fonts?.ready.then(() => { if (alive) measure(); }).catch(() => undefined);
    return () => { alive = false; observer.disconnect(); };
  }, [measure, measureKey, expanded]);

  const visible = phases.slice(Math.max(0, phases.length - fit.count));
  const status = phase === 'paused' ? 'paused' : phase === 'ended' ? 'ended' : recording ? 'recording' : null;
  const statusLabel = status === 'paused' ? '课间暂停' : status === 'ended' ? '已结束' : '记录中';

  return (
    <div ref={rootRef}
      className={'canvas-minutes-board canvas-minutes-phases' + (expanded ? ' is-expanded' : '')}
      data-compact={fit.compact} data-density={fit.density} data-head={fit.head}
      data-live={showLive || undefined}
      role={interactive ? 'region' : undefined} aria-label={interactive ? '课堂纪要' : undefined}>
      <div className="minutes-board-head">
        <span className="minutes-board-title">课堂纪要</span>
        {status && <span className="minutes-status" data-status={status}><i aria-hidden="true" />{statusLabel}</span>}
        <span className="minutes-ai-tag" title="由本场定稿字幕分阶段整理">AI 纪要</span>
      </div>
      <div className="mph-body" ref={bodyRef}>
        <div className="mph-measure" aria-hidden="true">
          {showHead && (
            <>
              <SummaryHeadBlock narrative={narrative} stream={headStream} measure mode="full" />
              <SummaryHeadBlock narrative={narrative} stream={headStream} measure mode="title" />
            </>
          )}
          {phases.map(item => <PhaseItem key={`m:${item.sequence}`} phase={item} measure />)}
          {hasDraft && (
            <>
              <DraftItem draft={draft} now={nowTick} measure stream={draftStream} fit="full" quiet={liveStatus?.state === 'noop'} />
              <DraftItem draft={draft} now={nowTick} measure stream={draftStream} fit="compact" quiet={liveStatus?.state === 'noop'} />
              <DraftItem draft={draft} now={nowTick} measure stream={draftStream} fit="title" quiet={liveStatus?.state === 'noop'} />
            </>
          )}
          {pending && <PendingRow measure hasDraft={!!draft} />}
          {warnText && <p className="mph-warn" data-warn-probe="full">{warnText}</p>}
          {warnText && <p className="mph-warn" data-warn-probe="single">{warnText}</p>}
        </div>
        <div className="mph-content" ref={contentRef}>
          {showHead && fit.head !== 'none' && (
            <SummaryHeadBlock narrative={narrative} stream={headStream} mode={fit.head} />
          )}
          {phases.length === 0 && !hasDraft && !pending && !warnText && (
            <p className="mph-empty">{emptyText}</p>
          )}
          {hasDraft && fit.draft !== 'none' && (
            <ol className="mph-list mph-draft-list" aria-label="当前实时总结">
              <DraftItem draft={draft} now={nowTick} stream={draftStream} fit={fit.draft} quiet={liveStatus?.state === 'noop'} />
            </ol>
          )}
          {visible.length > 0 && (
            <ol className="mph-list" aria-label="阶段纪要">
              {visible.map((item, index) => (
                <PhaseItem key={item.sequence} phase={item}
                  latest={index === visible.length - 1 && item.sequence === phases[phases.length - 1]!.sequence && !hasDraft} />
              ))}
            </ol>
          )}
          {pending && fit.pending && <PendingRow hasDraft={!!draft} />}
          {warnText && fit.warn !== 'none' && (
            <p className="mph-warn" data-tone={warnTone} data-warn-fit={fit.warn} role="status">{warnText}</p>
          )}
        </div>
        {showLive && (
          <p className="mph-live" aria-label="最近一行定稿字幕">
            <i aria-hidden="true" /><span>{liveText}</span>
          </p>
        )}
      </div>
    </div>
  );
}
