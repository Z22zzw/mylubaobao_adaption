import { useEffect, useRef, useState } from 'react';
import type { MinutesPhase, MinutesQuote, MinutesSummary } from '../../contracts/meeting-minutes.ts';
import { hasClassSummaryFields, minutesPhaseRange, minutesSpeechText, phaseQuoteDuplicated, summaryTopics } from '../../contracts/meeting-minutes.ts';
import { BatchStreamText } from './streaming-caption.tsx';
import './minutes-summary.css';

/**
 * 杂志正文层级：眉题 → 主标题 → 导语 → 议题（结论 / 思考 / 出处）→ 金句。
 * 层级只用三件东西建立：字号级差、两档字重（标题重、结论中、其余常规）、空白间距。
 * 不用装饰线、不用彩色、不做逐条错峰延迟——内容一到就上屏，毫秒级可见。
 * topics 优先，缺省时由 summaryTopics 把旧 sections 归一为同一套议题结构。
 */
function SummaryPhaseList({ phases, streaming = false, quotes }: { phases: MinutesPhase[]; streaming?: boolean; quotes?: MinutesQuote[] }) {
  const text = (value: string) => streaming ? <BatchStreamText text={value} /> : <>{value}</>;
  return (
    <ol className="ms-phase-list">
      {phases.map(phase => (
        <li className="ms-phase-item" key={phase.sequence}>
          <div className="ms-phase-top">
            <span className="ms-phase-no" aria-hidden="true">{String(phase.sequence).padStart(2, '0')}</span>
            <h5 className="ms-phase-title">{text(phase.title)}</h5>
            <time className="ms-phase-range">{minutesPhaseRange(phase)}</time>
          </div>
          <p className="ms-phase-conclusion">{text(phase.conclusion)}</p>
          {!!phase.points?.length && (
            <ul className="ms-phase-points">
              {phase.points.map((point, index) => (
                <li key={index}>
                  <span className="ms-phase-at">{point.at}</span>
                  <span className="ms-phase-text">{point.text}</span>
                </li>
              ))}
            </ul>
          )}
          {phase.quote && !phaseQuoteDuplicated(phase, quotes) && (
            <blockquote className="ms-phase-quote">
              <span>{text(phase.quote)}</span>
              {phase.quoteAt && <cite>{phase.quoteAt}</cite>}
            </blockquote>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * 课堂纪要（文档式）：课堂纪要眉题 + 一句判断标题 → 核心摘要（导语 + 最多 3 条）
 * → 阶段回顾（来自已核对的阶段纪要）→ 课堂原话 → 课后行动 → 待确认 → 来源说明。
 * 只有存在对应内容的栏目才出现：绝不补写未布置的行动项或未决问题。
 */
function ClassSummaryDoc({ summary, streaming = false, animated = false, pending = false }: {
  summary: MinutesSummary; streaming?: boolean; animated?: boolean; pending?: boolean;
}) {
  const text = (value: string) => streaming ? <BatchStreamText text={value} /> : <>{value}</>;
  const deck = summary.standfirst || summary.overview;
  const keyPoints = (summary.keyPoints ?? []).filter(Boolean).slice(0, 3);
  const phases = summary.phases ?? [];
  const quotes = (summary.quotes ?? []).filter(quote => quote.text?.trim()).slice(0, 3);
  const actions = (summary.actions ?? []).filter(Boolean);
  const open = (summary.openQuestions ?? []).filter(Boolean);
  return (
    <article className={'ms-doc ms-class-doc' + (animated ? ' is-animated' : '')}>
      {(summary.title || deck || pending) && (
        <header className="ms-class-head">
          <p className="ms-eyebrow">课堂纪要</p>
          {summary.title && <h3 className="ms-lead">{text(summary.title)}</h3>}
          {deck && <p className="ms-deck">{text(deck)}</p>}
          {pending && (
            <p className="ms-class-pending">
              <span className="ms-tl-dots" aria-hidden="true"><i /><i /><i /></span>
              <span>正在整理课堂要点…</span>
            </p>
          )}
        </header>
      )}
      {keyPoints.length > 0 && (
        <section className="ms-class-section">
          <h4 className="ms-section-label">核心摘要</h4>
          <ol className="ms-key-list">
            {keyPoints.map((point, index) => (
              <li key={index}><span className="ms-key-no" aria-hidden="true">{index + 1}</span><p>{text(point)}</p></li>
            ))}
          </ol>
        </section>
      )}
      {phases.length > 0 && (
        <section className="ms-class-section">
          <h4 className="ms-section-label">阶段回顾</h4>
          <SummaryPhaseList phases={phases} streaming={streaming} quotes={quotes} />
        </section>
      )}
      {quotes.length > 0 && (
        <section className="ms-class-section">
          <h4 className="ms-section-label">课堂原话</h4>
          <ul className="ms-quote-list">
            {quotes.map((quote, index) => (
              <li key={index}>
                <blockquote className="ms-quote"><span>{text(quote.text)}</span>{quote.at && <cite>{quote.at}</cite>}</blockquote>
              </li>
            ))}
          </ul>
        </section>
      )}
      {actions.length > 0 && (
        <section className="ms-class-section">
          <h4 className="ms-section-label">课后行动</h4>
          <ul className="ms-plain-list">
            {actions.map((item, index) => <li key={index}>{text(item)}</li>)}
          </ul>
        </section>
      )}
      {open.length > 0 && (
        <section className="ms-class-section">
          <h4 className="ms-section-label">待确认</h4>
          <ul className="ms-plain-list">
            {open.map((item, index) => <li key={index}>{text(item)}</li>)}
          </ul>
        </section>
      )}
      <p className="ms-source">依据本场定稿字幕整理，时间从开课起算</p>
    </article>
  );
}

export function MinutesStructuredContent({ summary, streaming = false, animated = false, pending = false }: {
  summary: MinutesSummary;
  streaming?: boolean;
  animated?: boolean;
  pending?: boolean;
}) {
  if (hasClassSummaryFields(summary)) {
    return <ClassSummaryDoc summary={summary} streaming={streaming} animated={animated} pending={pending} />;
  }
  const text = (value: string) => streaming ? <BatchStreamText text={value} /> : <>{value}</>;
  const topics = summaryTopics(summary);
  const deck = summary.standfirst || summary.overview;
  // 同一议题的多条观点归到一组，组名只出现一次：
  // 否则旧数据（按分区回退）会把「讨论要点」重复成六行，层级直接失效。
  const groups: Array<{ id: string; items: typeof topics }> = [];
  for (const topic of topics) {
    const last = groups.at(-1);
    if (last && last.id === topic.id) last.items.push(topic);
    else groups.push({ id: topic.id, items: [topic] });
  }

  return (
    <div className={'ms-doc' + (animated ? ' is-animated' : '')}>
      {summary.title && <h3 className="ms-lead">{text(summary.title)}</h3>}
      {deck && <p className="ms-deck">{text(deck)}</p>}
      {groups.length > 0 && (
        <div className="ms-topics">
          {groups.map((group, groupIndex) => (
            <section className="ms-topic" key={groupIndex}>
              <h4 className="ms-topic-head">
                <span className="ms-topic-no" aria-hidden="true">{String(groupIndex + 1).padStart(2, '0')}</span>
                <span className="ms-topic-name">{group.id}</span>
              </h4>
              {group.items.map((topic, index) => (
                <div className="ms-point" key={index}>
                  <p className="ms-claim">{text(topic.claim)}</p>
                  {topic.detail && <p className="ms-detail">{text(topic.detail)}</p>}
                  {topic.insight && <p className="ms-insight">{text(topic.insight)}</p>}
                  {!!topic.refs?.length && (
                    <p className="ms-refs">
                      {topic.refs.slice(0, 2).map(ref => (
                        <span className="ms-ref" key={`${ref.e}-${ref.at}`} title={ref.quote}>
                          <span className="ms-ref-at">{ref.at}</span>
                          <span className="ms-ref-quote">{ref.quote}</span>
                        </span>
                      ))}
                    </p>
                  )}
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
      {summary.quote && (
        <blockquote className="ms-quote">
          <span>{text(summary.quote)}</span>
          {summary.quoteAt && <cite>{summary.quoteAt}</cite>}
        </blockquote>
      )}
    </div>
  );
}

/** 归档/纪要面板用：静态渲染，无逐字与错峰动效。 */
export function MinutesSummaryView({ summary, compact = false }: { summary: MinutesSummary; compact?: boolean }) {
  return (
    <div className={`minutes-summary${compact ? ' minutes-summary-compact' : ''}`} aria-label="课堂纪要">
      <MinutesStructuredContent summary={summary} />
    </div>
  );
}

/**
 * 纪要朗读状态：画布结束态总结板与档案库共用同一套逻辑，走独立纪要语音路由。
 * 朗读的主场是会议结束后的大屏画布；档案库仅复用该能力供查阅。
 */
export function useMinutesSpeech(summary: MinutesSummary) {
  const [speaking, setSpeaking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const audio = useRef<HTMLAudioElement | null>(null);
  const url = useRef<string | null>(null);
  const controller = useRef<AbortController | null>(null);

  function stop() {
    controller.current?.abort();
    controller.current = null;
    audio.current?.pause();
    audio.current = null;
    if (url.current) { URL.revokeObjectURL(url.current); url.current = null; }
    setSpeaking(false);
  }

  useEffect(() => () => {
    controller.current?.abort();
    audio.current?.pause();
    if (url.current) URL.revokeObjectURL(url.current);
  }, []);

  async function speak() {
    if (speaking || busy) { stop(); return; }
    setBusy(true);
    setError('');
    const active = new AbortController();
    controller.current = active;
    try {
      const response = await fetch('/api/minutes/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: minutesSpeechText(summary) }),
        signal: active.signal,
      });
      if (!response.ok) throw new Error('朗读服务暂不可用，请稍后重试。');
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      url.current = objectUrl;
      const element = new Audio(objectUrl);
      audio.current = element;
      element.onended = stop;
      element.onerror = () => { setError('音频播放失败，请重试。'); stop(); };
      setSpeaking(true);
      await element.play();
    } catch (cause) {
      if ((cause as Error)?.name !== 'AbortError') setError(cause instanceof Error ? cause.message : '朗读失败，请重试。');
      stop();
    } finally {
      setBusy(false);
    }
  }

  return { speaking, busy, error, speak, stop };
}

/**
 * 画布用轻量朗读按钮：随画布 em 缩放，放大会话结束态总结板标题行。
 * 阻止指针冒泡，避免点击按钮触发节点拖动/选中。
 */
export function CanvasMinutesSpeechButton({ summary }: { summary: MinutesSummary }) {
  const { speaking, busy, error, speak } = useMinutesSpeech(summary);
  const active = speaking || busy;
  const label = active ? (busy && !speaking ? '准备中' : '停止') : '朗读';
  return (
    <span className="canvas-minutes-speech" onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}>
      <button type="button" onClick={() => void speak()} data-state={active ? (busy && !speaking ? 'busy' : 'speaking') : 'idle'}
        aria-label={active ? '停止朗读课堂纪要' : '朗读课堂纪要'}
        aria-busy={busy || undefined} aria-pressed={speaking || busy}
        title={active ? '停止朗读' : '朗读课堂纪要'}>
        {active
          ? <span className="speech-bars" aria-hidden="true"><i /><i /><i /></span>
          : <svg className="speech-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
            <path d="M8 5.6v12.8a.6.6 0 0 0 .92.5l10.1-6.4a.6.6 0 0 0 0-1L8.92 5.1A.6.6 0 0 0 8 5.6Z" />
          </svg>}
        <span>{label}</span>
      </button>
      {error && <em role="alert">{error}</em>}
    </span>
  );
}
