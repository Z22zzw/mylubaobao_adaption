import { useCallback, useEffect, useState } from 'react';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import type { MinutesDiagnostics, MinutesSkip, MinutesSkipReason } from '../../contracts/meeting-minutes.ts';
import { minutesApi } from './meeting-api.ts';

const skipReasonLabel: Record<MinutesSkipReason, string> = {
  chitchat: '离题闲聊',
  duplicate: '重复内容',
  admin: '课堂事务',
  noise: '杂音/听不清',
  low_value: '无有效信息',
  residual: '收尾残余',
  unknown: '未说明原因',
};

const gateReasonLabel: Record<string, string> = {
  empty_correction: '改写为空',
  no_change: '未改动',
  too_long: '篇幅过长',
  edit_ratio_exceeded: '改动过大',
  protected_entity: '专名/数字被改',
  inconsistent_edits: '改动说明不一致',
};

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function waitLabel(diag: MinutesDiagnostics, now: number): string {
  if (diag.checking || diag.draftInFlight) return '正在更新实时纪要…';
  if (diag.openChars <= 0) return '暂无待整理内容';
  if (diag.lastAction === 'error' && diag.nextCheckAt !== null) {
    const remaining = diag.nextCheckAt - now;
    return remaining > 0 ? `失败重试约 ${Math.max(1, Math.ceil(remaining / 1_000))} 秒后` : '马上重试';
  }
  if (diag.nextDraftAt === null || diag.nextDraftAt === undefined) return '等待新定稿后更新';
  const remaining = diag.nextDraftAt - now;
  return remaining <= 0 ? '有新定稿后更新' : `下次更新约 ${Math.max(1, Math.ceil(remaining / 1_000))} 秒后`;
}

/**
 * 控台「纪要」模块设置里的轻量诊断行：字数四元账本「已捕获 = 已整理 + 已跳过 + 待整理」，
 * 已跳过窗口可展开核对原文并单独重新整理；字幕纠错单列并注明不拦纪要。只读轮询，2 秒一次。
 */
export function MinutesDiagnosticsLine({ meetingId, phase }: { meetingId: string; phase: MeetingPhase }) {
  const [diagnostics, setDiagnostics] = useState<MinutesDiagnostics | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState('');
  const [showSkips, setShowSkips] = useState(false);
  const [skips, setSkips] = useState<MinutesSkip[]>([]);
  const [busySequence, setBusySequence] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (phase !== 'running' && phase !== 'paused' && phase !== 'ended') return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let alive = true;
    const interval = phase === 'ended' ? 1_500 : 2_000;
    async function refresh() {
      try {
        const next = await minutesApi.diagnostics(meetingId, controller.signal);
        if (!alive) return;
        setDiagnostics(next);
        setError('');
        if (phase !== 'ended' || next.summaryPending || next.checking) {
          timer = setTimeout(() => void refresh(), interval);
        }
      } catch {
        if (!alive) return;
        timer = setTimeout(() => void refresh(), interval * 2);
      }
    }
    void refresh();
    return () => { alive = false; controller.abort(); clearTimeout(timer); };
  }, [meetingId, phase, reloadTick]);

  useEffect(() => {
    if (!showSkips) return undefined;
    const controller = new AbortController();
    void minutesApi.skips(meetingId, controller.signal).then(result => setSkips(result.skips)).catch(() => undefined);
    return () => controller.abort();
  }, [meetingId, showSkips, reloadTick]);

  const loadSkips = useCallback(async () => {
    try {
      const result = await minutesApi.skips(meetingId, AbortSignal.timeout(10_000));
      setSkips(result.skips);
    } catch {
      setSkips([]);
    }
  }, [meetingId]);

  if (!diagnostics) return null;
  const now = Date.now();
  const failed = diagnostics.lastAction === 'error' && !!diagnostics.lastError;
  const detail = failed
    ? `上次失败：${diagnostics.lastError}${diagnostics.consecutiveFailures > 1 ? `（连续 ${diagnostics.consecutiveFailures} 次）` : ''}`
    : '';
  const correction = diagnostics.correction;
  const rejectedEntries = correction
    ? Object.entries(correction.rejectedByReason ?? {}).filter(([, count]) => (count ?? 0) > 0)
    : [];
  const dropped = diagnostics.droppedFields;
  const droppedEntries: Array<[string, number]> = dropped
    ? ([['标题', dropped.title], ['结论', dropped.conclusion], ['要点', dropped.point], ['原话', dropped.quote]] as Array<[string, number]>)
      .filter(([, count]) => count > 0)
    : [];

  async function retrySkip(skip: MinutesSkip) {
    setBusySequence(skip.sequence);
    setNotice('');
    setError('');
    try {
      const result = await minutesApi.retrySkip(meetingId, skip.sequence);
      if (result.status === 'saved') {
        const phaseTitle = (result.phase as { title?: string } | null)?.title ?? '新阶段';
        setNotice(`已从跳过的 ${skip.chars} 字中整理出「${phaseTitle}」`);
      } else {
        setNotice(`重新整理后仍判为${skipReasonLabel[result.skip.reason]}（${result.skip.note || '无课堂信息'}）`);
      }
      setReloadTick(tick => tick + 1);
      await loadSkips();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重新整理未成功。');
    } finally {
      setBusySequence(null);
    }
  }

  return (
    <div className="minutes-diagnostics" role="status" aria-live="polite">
      <p className="minutes-diagnostics-line">
        <span>已捕获 {diagnostics.capturedChars} 字</span>
        <span>已整理 {diagnostics.summarizedChars} 字（{diagnostics.phaseCount} 段）</span>
        <span>已跳过 {diagnostics.skippedChars} 字{diagnostics.skippedWindows > 0 ? `（${diagnostics.skippedWindows} 段）` : ''}</span>
        <span>待整理 {diagnostics.pendingChars} 字</span>
        {diagnostics.draftUpdatedAt && <span>草稿 {Math.max(0, Math.floor((now - diagnostics.draftUpdatedAt) / 1_000))} 秒前更新</span>}
        <span>{waitLabel(diagnostics, now)}</span>
      </p>
      {diagnostics.skippedWindows > 0 && (
        <p className="minutes-diagnostics-detail">
          <button type="button" aria-expanded={showSkips} onClick={() => setShowSkips(open => !open)}>
            {showSkips ? '收起跳过记录' : `查看已跳过的 ${diagnostics.skippedWindows} 段`}
          </button>
        </p>
      )}
      {showSkips && (
        <ul className="minutes-diagnostics-skips">
          {skips.length === 0 && <li className="minutes-skip-empty">正在读取跳过记录…</li>}
          {skips.map(skip => (
            <li key={skip.sequence}>
              <p className="minutes-skip-meta">
                <span>{clock(skip.startMs)}–{clock(skip.endMs)}</span>
                <span>{skip.chars} 字 · {skip.captionCount} 句</span>
                <span>{skipReasonLabel[skip.reason]}</span>
                <button type="button" disabled={busySequence !== null} onClick={() => void retrySkip(skip)}>
                  {busySequence === skip.sequence ? '重新整理中…' : '重新整理'}
                </button>
              </p>
              {skip.note && <p className="minutes-skip-note">{skip.note}</p>}
              {skip.preview && <p className="minutes-skip-preview">{skip.preview}</p>}
            </li>
          ))}
        </ul>
      )}
      {notice && <p className="minutes-diagnostics-detail">{notice}</p>}
      {droppedEntries.length > 0 && (
        <p className="minutes-diagnostics-correction">
          纪要字段被过滤（未达依据/格式要求）：{droppedEntries.map(([label, count]) => `${label} ${count}`).join(' · ')}
        </p>
      )}
      {correction && (
        <p className="minutes-diagnostics-correction">
          字幕纠错（只影响字幕原文，不拦纪要）：已纠 {correction.changed} · 超时 {correction.timeout}
          {correction.rejected > 0 ? ` · 被拒 ${correction.rejected}${rejectedEntries.length ? `（${rejectedEntries.map(([reason, count]) => `${gateReasonLabel[reason] ?? reason} ${count}`).join(' · ')}）` : ''}` : ''}
          {correction.dropped > 0 ? ` · 队列丢弃 ${correction.dropped}` : ''}
        </p>
      )}
      {(detail || failed) && (
        <p className="minutes-diagnostics-detail" data-error={failed || undefined}>
          <span>{detail}</span>
          {failed && (
            <button type="button" disabled={retrying} onClick={() => {
              setRetrying(true);
              setError('');
              void minutesApi.retry(meetingId).then(() => {
                setRetrying(false);
                setReloadTick(tick => tick + 1);
              }).catch(cause => {
                setRetrying(false);
                setError(cause instanceof Error ? cause.message : '重试未成功。');
              });
            }}>{retrying ? '重试中…' : '重试'}</button>
          )}
        </p>
      )}
      {error && <p className="minutes-diagnostics-detail" data-error>{error}</p>}
    </div>
  );
}
