import { useEffect, useRef, useState } from 'react';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import { Button, Segmented, Switch } from '../../components/ui/controls.tsx';
import type { InteractionBotSnapshot, InteractionFeed, InteractionFeedItem, InteractionMetrics } from '../../contracts/interaction.ts';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { InteractionEntrySettings } from '../meeting/interaction-entry-settings.tsx';
import { interactionApi, meetingErrorText } from '../meeting/meeting-api.ts';
import { voiceCommandText } from '../voice-command/use-voice-command-status.ts';
import type { useInteractionEntrySetup } from '../meeting/use-interaction-entry-setup.ts';

type Kind = 'question' | 'reflection';
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const onStageCountOf = (list: InteractionFeedItem[] | undefined) => list ? new Set(list.filter(item => item.onStage).map(item => item.groupId)).size : 0;

/**
 * 控台「互动」：手机入口（互动码开关与二维码）、内化学伴状态、互动指标与导播列表。
 * 导播可置顶某条（排在展示最前）、把某条「不上屏」隐藏，或一键恢复全部；不改写原记录。
 */
export function AdminInteractPanel({ meetingId, phase, metrics, setup, entryEnabled, onToggleEntry, blocked }: {
  meetingId: string;
  phase: MeetingPhase;
  metrics: InteractionMetrics | null;
  setup: ReturnType<typeof useInteractionEntrySetup>;
  entryEnabled: boolean;
  onToggleEntry: (enabled: boolean) => void;
  blocked: boolean;
}) {
  const [feed, setFeed] = useState<InteractionFeed | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [kind, setKind] = useState<Kind>('question');
  const [pending, setPending] = useState(false);
  const [raisePending, setRaisePending] = useState(false);
  const [answerPendingId, setAnswerPendingId] = useState<string | null>(null);
  const [releasePendingId, setReleasePendingId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const signature = useRef('');
  const readOnly = phase === 'ended';

  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function refresh() {
      const controller = new AbortController();
      try {
        const next = await interactionApi.feed(meetingId, controller.signal);
        if (!alive) return;
        const voice = next.voiceCommand;
        const key = [next.revision, next.pinned.join(','), next.hidden.join(','),
          next.raiseEnabled ? 1 : 0,
          next.raises.map(item => `${item.participantId}:${item.raisedAt}:${item.authorName}`).join(','),
          voice ? `${voice.state}:${voice.text ?? ''}:${voice.message ?? ''}:${voice.at}` : '',
          next.questions[0]?.sequence ?? 0, next.reflections[0]?.sequence ?? 0,
          next.questions.map(item => `${item.id}:${item.onStage ? 1 : 0}:${item.displayRank ?? 0}:${item.botReply?.text.length ?? 0}:${item.botStatus ?? ''}`).join(',')].join('|');
        if (key !== signature.current) {
          signature.current = key;
          setFeed(next);
        }
        setError('');
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') setError(meetingErrorText(cause, '无法读取手机互动内容。'));
      } finally {
        if (alive) timer = window.setTimeout(refresh, 1_500);
      }
    }
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, reload]);

  async function apply(pinned: string[], hidden: string[]) {
    if (!feed || pending || readOnly) return;
    setPending(true);
    setActionError('');
    try {
      const saved = await interactionApi.setDirector(meetingId, pinned, hidden);
      setFeed(current => current ? { ...current, pinned: saved.pinned, hidden: saved.hidden } : current);
    } catch (cause) {
      setActionError(meetingErrorText(cause, '展示内容未得到确认，请重试。'));
      setReload(current => current + 1);
    } finally {
      setPending(false);
    }
  }

  function togglePin(item: InteractionFeedItem) {
    if (!feed) return;
    const pinned = feed.pinned.includes(item.groupId)
      ? feed.pinned.filter(id => id !== item.groupId)
      : [item.groupId, ...feed.pinned];
    void apply(pinned, feed.hidden);
  }

  function toggleHide(item: InteractionFeedItem) {
    if (!feed) return;
    if (feed.hidden.includes(item.groupId)) {
      void apply(feed.pinned, feed.hidden.filter(id => id !== item.groupId));
      return;
    }
    void apply(feed.pinned.filter(id => id !== item.groupId), [...feed.hidden, item.groupId]);
  }

  async function clearRaises() {
    if (!feed || raisePending || readOnly) return;
    setRaisePending(true);
    setActionError('');
    try {
      await interactionApi.clearRaises(meetingId);
      setFeed(current => (current ? { ...current, raises: [] } : current));
    } catch (cause) {
      setActionError(meetingErrorText(cause, '举手列表未清空，请重试。'));
      setReload(current => current + 1);
    } finally {
      setRaisePending(false);
    }
  }

  async function answerRaiser(participantId: string) {
    if (phase !== 'running' || answerPendingId) return;
    setAnswerPendingId(participantId);
    setActionError('');
    try {
      const result = await interactionApi.answerBot(meetingId, { participantId });
      if (result.status === 'failed') setActionError(result.error || '鲁宝宝没能回答，请重试。');
      setReload(current => current + 1);
    } catch (cause) {
      setActionError(meetingErrorText(cause, '鲁宝宝没能回答，请重试。'));
    } finally {
      setAnswerPendingId(null);
    }
  }

  async function releaseStudent(studentId: string) {
    if (releasePendingId || readOnly) return;
    setReleasePendingId(studentId);
    setActionError('');
    try {
      await interactionApi.releaseStudent(meetingId, studentId);
      setReload(current => current + 1);
    } catch (cause) {
      setActionError(meetingErrorText(cause, '释放学生登录未成功，请重试。'));
    } finally {
      setReleasePendingId(null);
    }
  }

  // 与讲台展示同一排序：置顶/上屏位次优先，未入高频（仅聊天流）随后，隐藏项沉底保留以便恢复。
  const items = feed ? [...(kind === 'question' ? feed.questions : feed.reflections)].sort((a, b) => {
    const ah = feed.hidden.includes(a.groupId) ? 1 : 0;
    const bh = feed.hidden.includes(b.groupId) ? 1 : 0;
    if (ah !== bh) return ah - bh;
    const ar = a.displayRank ?? Number.MAX_SAFE_INTEGER;
    const br = b.displayRank ?? Number.MAX_SAFE_INTEGER;
    if (ar !== br) return ar - br;
    return b.createdAt - a.createdAt;
  }) : [];
  const changed = !!feed && (feed.pinned.length > 0 || feed.hidden.length > 0);

  return (
    <section className="admin-feed" aria-label="互动导播">
      <div className="admin-interact-entry" role="group" aria-label="手机互动入口">
        <div className="console-heading-row">
          <h3 className="console-heading">手机互动入口</h3>
          <Switch label="显示互动码" checked={entryEnabled} disabled={blocked || readOnly} onChange={onToggleEntry} />
        </div>
        <InteractionEntrySettings setup={setup} live={!readOnly} blocked={blocked} qrEnabled={entryEnabled} />
      </div>
      <div className="admin-raises" role="group" aria-label="举手同学">
        <div className="admin-interact-bar">
          <span className="meeting-hint" role="status">
            {!feed ? '正在读取举手…'
              : feed.raises.length === 0 ? '暂无同学举手'
                : `举手 ${feed.raises.length} 人`}
          </span>
          <Button disabled={!feed?.raises.length || raisePending || readOnly}
            onClick={() => void clearRaises()}>清空举手</Button>
        </div>
        {!!feed?.raises.length && (
          <ol className="admin-raise-list" aria-label="举手列表">
            {feed.raises.map((item, index) => (
              <li key={item.participantId} className="admin-raise-item">
                <span className="admin-raise-order" aria-hidden="true">{index + 1}</span>
                <SpeakerAvatar name={item.authorName} asset={item.authorAvatar} className="admin-feed-avatar" />
                <span className="admin-raise-name">{item.authorName}</span>
                <time className="small muted admin-raise-time" dateTime={new Date(item.raisedAt).toISOString()}>
                  {timeFormat.format(new Date(item.raisedAt))}
                </time>
                <Button className="admin-raise-answer" disabled={phase !== 'running' || answerPendingId !== null}
                  onClick={() => void answerRaiser(item.participantId)}>
                  {answerPendingId === item.participantId ? '应答中…' : '让鲁宝宝回答'}
                </Button>
              </li>
            ))}
          </ol>
        )}
      </div>
      <BotStatus meetingId={meetingId} />
      {feed?.voiceCommand && (
        <p className="admin-voice-status" role="status" aria-live="polite" data-state={feed.voiceCommand.state}>
          <span className="admin-voice-label">语音唤醒</span>
          <span className="admin-voice-text">{voiceCommandText(feed.voiceCommand)}</span>
        </p>
      )}
      <div className="admin-metrics" aria-label="本场互动">
        <span><b>{metrics ? metrics.online : '—'}</b>在线</span>
        <span><b>{metrics ? metrics.interacting : '—'}</b>互动</span>
        <span><b>{metrics ? metrics.submitted : '—'}</b>提交</span>
      </div>
      {(() => {
        // 每个学生档案同一时刻只允许一台手机登录；换手机或旧手机丢失时在此释放。
        const students = (metrics?.onlineParticipants ?? []).filter(item => item.studentId);
        if (!students.length) return null;
        return (
          <div className="admin-online-students" role="group" aria-label="在线学生登录">
            <span className="meeting-hint">在线学生 · 每人只允许一台手机登录</span>
            <ul className="admin-online-list">
              {students.map(item => (
                <li key={item.studentId ?? item.participantId} className="admin-online-item">
                  <span className="admin-online-name">{item.name}</span>
                  <button type="button" className="admin-feed-toggle"
                    disabled={!!releasePendingId || readOnly}
                    title={readOnly ? '本课程已结束，不能再调整登录状态' : '释放后该学生可在新手机上重新选择本人'}
                    onClick={() => { if (item.studentId) void releaseStudent(item.studentId); }}>
                    {releasePendingId === item.studentId ? '释放中…' : '释放登录'}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })()}
      {phase === 'draft' && <p className="meeting-hint">上课并开启互动码后，手机才能提问和发送心得。</p>}
      <div className="admin-feed-bar">
        <Segmented label="互动内容分类" value={kind} onChange={setKind}
          options={[
            { value: 'question', label: `提问 ${feed?.questions.length ?? 0} · 上屏 ${onStageCountOf(feed?.questions)}` },
            { value: 'reflection', label: `心得 ${feed?.reflections.length ?? 0} · 上屏 ${onStageCountOf(feed?.reflections)}` },
          ]} />
      </div>
      <div className="admin-interact-bar">
        <span className="meeting-hint">
          {feed?.hidden.length ? `已隐藏 ${feed.hidden.length} 组` : '全部默认显示'}
          {feed?.pinned.length ? ` · 已置顶 ${feed.pinned.length} 组` : ''}
        </span>
        <Button disabled={!changed || pending || readOnly} onClick={() => feed && void apply([], [])}>恢复全部</Button>
      </div>
      {actionError && <p className="meeting-hint" role="alert">{actionError}</p>}
      {error && <div className="course-panel-actions">
        <p className="meeting-hint" role="alert">{error}</p>
        <Button onClick={() => setReload(current => current + 1)}>重试读取</Button>
      </div>}
      {!feed && !error && <p className="meeting-hint" role="status">正在读取手机互动…</p>}
      {feed && (items.length ? (
        <ol className="admin-feed-list" aria-label={kind === 'question' ? '手机提问' : '手机心得'}>
          {items.map(item => {
            const onPin = feed.pinned.includes(item.groupId);
            const hidden = feed.hidden.includes(item.groupId);
            return (
              <li key={item.id} className="admin-feed-item" data-pinned={onPin} data-hidden={hidden}>
                <p className="admin-feed-text">{item.text.trim()}</p>
                <p className="admin-feed-note">
                  <span className="admin-feed-status" data-state={hidden ? 'hidden' : item.onStage ? 'stage' : 'stream'}>
                    {hidden ? '已隐藏 · 不上屏'
                      : item.displayRank ? (kind === 'question' ? `高频第 ${item.displayRank}` : `上屏第 ${item.displayRank}`)
                        : (kind === 'question' ? '未入高频 · 仅聊天流' : '未上屏 · 仅聊天流')}
                  </span>
                  {item.botReply && <span className="admin-feed-reply">鲁宝宝：{item.botReply.text}</span>}
                  {item.botStatus === 'failed' && <span className="admin-feed-reply" data-failed="true">鲁宝宝未生成回复</span>}
                </p>
                <div className="admin-feed-meta">
                  <span className="small muted admin-feed-author">
                    <SpeakerAvatar name={item.authorName || '匿名'} asset={item.authorAvatar} className="admin-feed-avatar" />
                    {item.authorName || '匿名'} · {timeFormat.format(new Date(item.createdAt))}
                    {item.bot ? ' · 鲁宝宝提问' : item.participantCount ? ` · ${item.participantCount} 人关注` : ''}
                  </span>
                  <span className="admin-feed-actions">
                    <button type="button" className="admin-feed-toggle" aria-pressed={onPin}
                      disabled={pending || readOnly || hidden}
                      title={hidden ? '已隐藏的内容不能置顶' : undefined}
                      onClick={() => togglePin(item)}>{onPin ? '已置顶' : '置顶'}</button>
                    <button type="button" className="admin-feed-toggle admin-feed-hide" aria-pressed={hidden}
                      disabled={pending || readOnly}
                      title={readOnly ? '本课程已结束，不能再调整展示内容' : undefined}
                      onClick={() => toggleHide(item)}>{hidden ? '已隐藏 · 恢复' : '不上屏'}</button>
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="meeting-hint">{kind === 'question' ? '暂未收到手机提问。' : '暂未收到手机心得。'}</p>
      ))}
    </section>
  );
}

/**
 * 鲁宝宝状态行：名称固定「鲁宝宝」，默认随课堂启用；只显示模型可用性与可折叠的最近动态（欢迎 / 回复 / 阶段小结）。
 * 未配置模型 Key 时如实提示，不提供开关、改名或子开关。
 */
function BotStatus({ meetingId }: { meetingId: string }) {
  const [bot, setBot] = useState<InteractionBotSnapshot | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const signature = useRef('');

  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function refresh() {
      const controller = new AbortController();
      try {
        const next = await interactionApi.bot(meetingId, controller.signal);
        if (!alive) return;
        const key = JSON.stringify(next);
        if (key !== signature.current) {
          signature.current = key;
          setBot(next);
        }
        setError('');
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') setError(meetingErrorText(cause, '无法读取鲁宝宝状态。'));
      } finally {
        if (alive) timer = window.setTimeout(refresh, 3_000);
      }
    }
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, reload]);

  const status = !bot ? '正在读取…' : !bot.available ? '未配置模型 Key，暂不可用' : `已就绪 · ${bot.model}`;
  return (
    <div className="admin-bot" role="group" aria-label="鲁宝宝">
      <p className="admin-bot-status" role={error ? 'alert' : 'status'}>
        <span className="admin-bot-name"><SpeakerAvatar kind="bot" className="admin-bot-avatar" />{bot?.name ?? '鲁宝宝'}</span>
        <span className="admin-bot-state">{error || status}</span>
        {error && <button type="button" className="admin-bot-retry" onClick={() => setReload(current => current + 1)}>重试</button>}
      </p>
      {bot && bot.recent.length > 0 && (
        <details className="admin-bot-details">
          <summary>最近动态 {bot.recent.length}</summary>
          <ul className="admin-bot-recent" aria-label="鲁宝宝最近动态">
            {bot.recent.map((item, index) => (
              <li key={`${item.createdAt}-${index}`} className="admin-bot-activity" data-status={item.status}>
                <time className="admin-bot-time" dateTime={new Date(item.createdAt).toISOString()}>
                  {timeFormat.format(new Date(item.createdAt))}
                </time>
                <span className="admin-bot-activity-text">
                  {item.status === 'failed' ? `未生成：${item.error || '生成失败'}`
                    : item.kind === 'summary' ? `阶段小结 · ${item.text}`
                      : item.kind === 'share' ? `观点 · ${item.text}`
                        : item.kind === 'question' ? `提问 · ${item.text}` : item.text}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
