import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, EmptyState, IconButton } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { formatCaptionTime, type CaptionSegment, type CaptionTranscript } from '../../contracts/captions.ts';
import { archiveMinutesIssue, archiveMissingMaterials } from '../../contracts/meeting-archive.ts';
import type { MeetingArchiveDetail } from '../../contracts/meeting-archive.ts';
import type { MeetingMinutes } from '../../contracts/meeting-minutes.ts';
import type { MeetingArchiveSummary } from '../../contracts/meeting.ts';
import type { RecordingArchive, RecordingGap, RecordingPlaybackSpan } from '../../contracts/recording.ts';
import { useVoiceCommandCapture } from '../voice-command/use-agent-voice.ts';
import { meetingApi, meetingErrorText, MeetingRequestError } from '../meeting/meeting-api.ts';
import { MinutesEvidence } from '../meeting/minutes-evidence.tsx';
import { MinutesSummaryView } from '../meeting/minutes-summary.tsx';
import { useMeetingMinutes } from '../meeting/meeting-minutes.tsx';
import { archiveApi } from './archive-api.ts';
import { useIsAdmin } from '../auth/session-role.ts';
import { ArchiveDialog } from './archive-dialog.tsx';
import { ArchivedQuestions } from './archived-questions.tsx';
import { deleteMeetingRecordCommand, exportMeetingRecordCommand, latestMeetingRecordCommand,
  matchesDeleteMeetingRecordCommand, matchesExportMeetingRecordCommand, matchesLatestMeetingRecordCommand } from './meeting-record-voice.ts';
import { playbackCaptionId } from './playback-caption.ts';

const meetingDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const meetingCardTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const recordingTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const recordingGapReason: Record<RecordingGap['reason'], string> = {
  paused: '会议暂停',
  interrupted: '录音中断',
  'unconfirmed-tail': '尾段未确认',
};
const meetingTitle = (record: { topic: string }) => record.topic || '未命名课堂';
const recordButtonId = (id: string) => `open-meeting-archive-${id}`;

function MeetingTime({ value, format = meetingDateFormat }: { value: number | null; format?: Intl.DateTimeFormat }) {
  if (value === null) return '—';
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{format.format(date)}</time>;
}

function MeetingFacts({ record }: { record: { speaker: string; startedAt: number | null; endedAt: number | null } }) {
  return (
    <dl className="archive-record-data">
      <div><dt>演讲人</dt><dd>{record.speaker || '—'}</dd></div>
      <div><dt>开始时间</dt><dd><MeetingTime value={record.startedAt} /></dd></div>
      <div><dt>结束时间</dt><dd><MeetingTime value={record.endedAt} /></dd></div>
    </dl>
  );
}

function RecordingMaterial({ meetingId, recording, onPosition }: {
  meetingId: string;
  recording?: RecordingArchive;
  onPosition?: (seconds: number | null) => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playbackError, setPlaybackError] = useState(false);
  const hasRecording = !!recording && recording.byteLength > 0;

  useEffect(() => {
    if (!audio.current || !onPosition || !hasRecording) return;
    const player = audio.current;
    const publish = onPosition;
    let engaged = false;
    let animationFrame: number | undefined;

    function cancelFrame() {
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame);
      animationFrame = undefined;
    }

    function sync() {
      if (!engaged) return;
      publish(player.readyState < HTMLMediaElement.HAVE_METADATA || player.error || player.ended ? null : player.currentTime);
    }

    function schedule() {
      if (animationFrame === undefined && !player.paused && !player.ended && !player.seeking &&
          !player.error && player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        animationFrame = requestAnimationFrame(() => {
          animationFrame = undefined;
          sync();
          schedule();
        });
      }
    }

    function engage() {
      engaged = true;
      sync();
      schedule();
    }

    function settle() {
      cancelFrame();
      sync();
    }

    function reset() {
      engaged = false;
      cancelFrame();
      publish(null);
    }

    const listeners = {
      play: engage, playing: engage, seeking: engage, seeked: engage,
      loadedmetadata: sync, timeupdate: sync, pause: settle, waiting: settle,
      ended: reset, emptied: reset, error: reset,
    };
    for (const [event, handler] of Object.entries(listeners)) player.addEventListener(event, handler);
    return () => {
      cancelFrame();
      for (const [event, handler] of Object.entries(listeners)) player.removeEventListener(event, handler);
    };
  }, [meetingId, hasRecording, onPosition]);

  return (
    <section className="card">
      <h2>会议录音</h2>
      {recording && recording.byteLength > 0 ? <>
        <audio ref={audio} className="archive-recording-audio archive-record-notice" aria-label="会议录音"
          src={archiveApi.audioUrl(meetingId)} controls preload="metadata" onError={() => setPlaybackError(true)} />
        {playbackError && <div className="archive-actions archive-record-notice">
          <span className="small" role="alert">无法读取录音。</span>
          <Button onClick={() => {
            setPlaybackError(false);
            audio.current?.load();
          }}>重新加载录音</Button>
        </div>}
        {recording.availability === 'partial' && (
          <p className="small muted archive-record-notice">录音有缺段，可以播放已保存的部分。</p>
        )}
      </> : <p className="small muted archive-record-notice">本场没有保存录音。</p>}
      {!!recording?.gaps.length && (
        <ul className="archive-materials" aria-label="录音间隔">
          {recording.gaps.map(gap => (
            <li key={`${gap.startedAt}-${gap.endedAt}-${gap.reason}`}>
              <span>{recordingGapReason[gap.reason]}</span>
              <span className="small muted">
                <MeetingTime value={gap.startedAt} format={recordingTimeFormat} /> – <MeetingTime value={gap.endedAt} format={recordingTimeFormat} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CaptionTime({ milliseconds }: { milliseconds: number }) {
  return <time dateTime={`PT${milliseconds / 1_000}S`}>{formatCaptionTime(milliseconds)}</time>;
}

const TranscriptLine = memo(function TranscriptLine({ segment, current }: { segment: CaptionSegment; current: boolean }) {
  return <li aria-current={current ? 'true' : undefined}>
    <div className="small muted archive-caption-range">
      <CaptionTime milliseconds={segment.startMs} />{' 至 '}<CaptionTime milliseconds={segment.endMs} />
    </div>
    <p className="archive-caption-text">{segment.text}</p>
  </li>;
});

function PlaybackMaterials({ meetingId, recording, timeline, transcript }: {
  meetingId: string;
  recording?: RecordingArchive;
  timeline?: readonly RecordingPlaybackSpan[];
  transcript?: CaptionTranscript;
}) {
  const current = useRef<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  // 逐字稿默认按固定高度折叠展示，避免整场字幕一次铺开淹没其它档案资料。
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);
  const finalCaptions = transcript?.segments;
  const collapsibleTranscript = (finalCaptions?.length ?? 0) > 4;
  const onPosition = useCallback((seconds: number | null) => {
    const next = seconds !== null && timeline && finalCaptions ? playbackCaptionId(seconds, timeline, finalCaptions) : null;
    if (current.current !== next) {
      current.current = next;
      setActiveId(next);
    }
  }, [timeline, finalCaptions]);
  const canSync = !!timeline?.length && !!finalCaptions?.length;

  return <>
    <RecordingMaterial meetingId={meetingId} recording={recording} onPosition={canSync ? onPosition : undefined} />
    <section className="card" aria-labelledby="archive-transcript-title">
      <h2 id="archive-transcript-title">逐字稿</h2>
      {transcript?.incomplete && <p className="small muted archive-record-notice">
        {finalCaptions?.length ? '实时字幕有中断，以下为已定稿内容。' : '实时字幕有中断。'}
      </p>}
      {finalCaptions?.length ? <>
          <p className="small muted archive-record-notice">时间以会议开始为零点。</p>
          <div className={collapsibleTranscript && !transcriptExpanded
            ? 'archive-caption-collapse is-collapsed' : 'archive-caption-collapse'}>
            <ol id="archive-caption-list" className="archive-materials archive-caption-list" role="list" aria-label="已定稿字幕">
              {finalCaptions.map(segment => <TranscriptLine key={segment.id} segment={segment} current={canSync && segment.id === activeId} />)}
            </ol>
          </div>
          {collapsibleTranscript && (
            <div className="archive-caption-toggle">
              <Button aria-expanded={transcriptExpanded} aria-controls="archive-caption-list"
                onClick={() => setTranscriptExpanded(open => !open)}>
                {transcriptExpanded ? '收起逐字稿' : `展开全部（共 ${finalCaptions.length} 段）`}
              </Button>
            </div>
          )}
        </> : <p className="small muted archive-record-notice">本场没有保存逐字稿。</p>}
    </section>
  </>;
}

function MinutesMaterial({ minutes: initial }: { minutes: MeetingMinutes }) {
  const { state, busy, actionError, retry, readError, retryRead } = useMeetingMinutes(initial.meetingId, 'ended', initial);
  const canManage = useIsAdmin();
  const minutes = state ?? initial;
  const { version } = minutes;
  const issue = archiveMinutesIssue(minutes);
  const generationError = minutes.status === 'error' ? minutes.error : null;
  return (
    <section className="card" aria-label="课堂纪要">
      <h2>课堂纪要</h2>
      {issue && <p className="small muted archive-record-notice" role="status">{issue}</p>}
      {generationError && !issue?.includes(generationError) &&
        <p className="small archive-record-notice" role="alert">{generationError}</p>}
      {version && <>
        <dl className="archive-record-data">
          <div><dt>版本</dt><dd>{version.kind === 'final' ? '最终版' : '阶段版'}</dd></div>
          <div><dt>已处理字幕</dt><dd>{version.coverage.segmentCount} 段定稿字幕 · <CaptionTime milliseconds={version.coverage.startMs} />
            {'–'}<CaptionTime milliseconds={version.coverage.endMs} /></dd></div>
          <div><dt>更新时间</dt><dd><MeetingTime value={version.updatedAt} /></dd></div>
        </dl>
        {version.summary ? <MinutesSummaryView summary={version.summary} /> :
          <p className="archive-record-notice archive-minutes-content">{version.text}</p>}
        <MinutesEvidence evidence={version.evidence} />
      </>}
      {canManage && minutes.enabled && minutes.status === 'error' && <Button disabled={busy}
        onClick={() => void retry()}>重试生成纪要</Button>}
      {actionError && <p role="alert">{actionError}</p>}
      {readError && <div className="archive-actions archive-record-notice">
        <p role="alert">{readError}</p><Button onClick={retryRead}>重试读取纪要</Button>
      </div>}
    </section>
  );
}

function ArchiveReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="archive-empty">
      <EmptyState>
        <p role="alert">{message}</p>
        <Button onClick={onRetry}>重试</Button>
      </EmptyState>
    </div>
  );
}

function MeetingArchiveDetails({ record, meetingAudioBusy, onBack, onRemoved }: {
  record: MeetingArchiveSummary;
  meetingAudioBusy: boolean;
  onBack: () => void;
  onRemoved: (message: string) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ detail: MeetingArchiveDetail } | { error: string } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [confirmation, setConfirmation] = useState<{ action: 'export' | 'delete'; hash: string } | null>(null);
  const [voiceNotice, setVoiceNotice] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const title = useRef<HTMLHeadingElement>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const voiceOrigin = useRef<string | null>(null);
  const detail = result && 'detail' in result ? result.detail : null;
  const meeting = detail?.meeting ?? record;
  const archiveLoaded = detail !== null;
  const canManage = useIsAdmin();
  // 教务组只查阅与导出：不显示删除、语音指令与重试生成纪要。
  const canDelete = canManage && (detail?.canDelete ?? false);
  const voice = useVoiceCommandCapture({ scopeKey: record.id, commandLabel: '档案语音指令', onFinal: prepareVoiceAction });
  const listening = voice.state !== 'idle';
  const voicePrompt = canDelete
    ? `请说「${exportMeetingRecordCommand}」或「${deleteMeetingRecordCommand}」`
    : `请说「${exportMeetingRecordCommand}」`;
  const missingMaterials = detail ? archiveMissingMaterials.filter(({ kind }) =>
    kind === 'timed-captions' ? !detail.transcript?.segments.length : kind === 'minutes' && !detail.minutes) : [];

  useLayoutEffect(() => { title.current?.focus(); }, []);
  useLayoutEffect(() => () => {
    voiceOrigin.current = null;
    exportRequest.current?.abort();
  }, []);
  useEffect(() => {
    const clearPendingAction = () => {
      voiceOrigin.current = null;
      setConfirmation(null);
      exportRequest.current?.abort();
      setExporting(false);
    };
    window.addEventListener('pagehide', clearPendingAction);
    window.addEventListener('hashchange', clearPendingAction);
    return () => {
      window.removeEventListener('pagehide', clearPendingAction);
      window.removeEventListener('hashchange', clearPendingAction);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void archiveApi.details(record.id, controller.signal).then(detail => {
      if (!controller.signal.aborted) setResult({ detail });
    }, error => {
      if (!controller.signal.aborted) setResult({ error: meetingErrorText(error, '无法读取会议档案，请重试。') });
    });
    return () => controller.abort();
  }, [record.id, attempt]);

  useEffect(() => {
    if (!archiveLoaded || canDelete) return;
    let active = true;
    async function checkCurrent() {
      try {
        const current = await meetingApi.current();
        if (active && current.id !== record.id) {
          setResult(previous => previous && 'detail' in previous
            ? { detail: { ...previous.detail, canDelete: true } } : previous);
        }
      } catch { /* The server continues to enforce archive deletion permissions. */ }
    }
    const onFocus = () => void checkCurrent();
    window.addEventListener('focus', onFocus);
    onFocus();
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [record.id, archiveLoaded, canDelete]);

  function cancelPendingAction() {
    voiceOrigin.current = null;
    voice.close();
    setConfirmation(null);
    setVoiceNotice('');
  }

  function toggleVoice() {
    if (!canManage) return;
    if (listening) {
      cancelPendingAction();
      return;
    }
    if (!detail || confirmation || exportRequest.current) return;
    if (meetingAudioBusy) {
      setVoiceNotice('会议正在使用麦克风，请使用页面按钮。');
      return;
    }
    setVoiceNotice('');
    voiceOrigin.current = window.location.hash;
    voice.start();
  }

  function openDeleteConfirmation() {
    if (!canDelete || exportRequest.current) return;
    cancelPendingAction();
    setDeleteError('');
    setConfirmation({ action: 'delete', hash: window.location.hash });
  }

  function prepareVoiceAction(text: string) {
    const origin = voiceOrigin.current;
    voiceOrigin.current = null;
    if (origin !== window.location.hash || !detail || confirmation || exportRequest.current) return;
    if (matchesExportMeetingRecordCommand(text)) {
      setConfirmation({ action: 'export', hash: origin });
    } else if (matchesDeleteMeetingRecordCommand(text)) {
      if (canDelete) openDeleteConfirmation();
      else setVoiceNotice('请先退出这场会议，再删除档案。');
    } else {
      setVoiceNotice(`${voicePrompt}。`);
    }
  }

  async function download() {
    if (exportRequest.current) return;
    cancelPendingAction();
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true);
    setExportError('');
    try {
      await archiveApi.download(record.id, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setExportError(meetingErrorText(error, '无法导出会议资料，请重试。'));
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  }

  async function remove() {
    if (deleting) return;
    if (!canDelete || confirmation?.action !== 'delete' || confirmation.hash !== window.location.hash) {
      cancelPendingAction();
      return;
    }
    setDeleting(true);
    setDeleteError('');
    try {
      await archiveApi.remove(record.id);
      onRemoved('已删除课堂记录。');
    } catch (error) {
      if (error instanceof MeetingRequestError && error.status === 404) {
        onRemoved('课堂记录已不存在，列表已更新。');
      } else {
        setDeleteError(meetingErrorText(error, '无法删除课堂记录，请重试。'));
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="page-head archive-heading">
        <h1 ref={title} tabIndex={-1}>{meetingTitle(meeting)}</h1>
        <div className="archive-actions">
          <Button onClick={() => { cancelPendingAction(); onBack(); }}>返回课堂记录</Button>
          {detail && <>
            {canManage && <IconButton icon="mic" label={listening ? '取消档案语音指令' : '说一条档案指令'}
              aria-pressed={listening} aria-describedby={listening ? 'archive-detail-voice-status' : undefined}
              aria-disabled={exporting || undefined} onClick={event => {
                event.currentTarget.focus();
                toggleVoice();
              }} onKeyDown={event => {
                if (event.key === 'Escape' && listening) {
                  event.preventDefault();
                  cancelPendingAction();
                }
              }} />}
            <Button variant="primary" disabled={exporting} onClick={() => void download()}>
              {exporting ? '正在准备导出…' : '导出会议资料'}
            </Button>
            {canManage && <Button disabled={!detail.canDelete || exporting}
              aria-describedby={detail.canDelete ? undefined : 'archive-delete-unavailable'}
              onClick={event => {
                event.currentTarget.focus();
                openDeleteConfirmation();
              }}>删除本堂记录</Button>}
          </>}
        </div>
      </div>
      {!result && <p className="small muted" role="status">正在读取会议档案…</p>}
      {result && 'error' in result && (
        <ArchiveReadError message={result.error} onRetry={() => {
          setResult(null);
          setAttempt(previous => previous + 1);
        }} />
      )}
      {detail && <>
        {listening && <p id="archive-detail-voice-status" className="small muted" role="status">
          {voice.state === 'starting' ? '正在准备本机语音…' : voicePrompt}
        </p>}
        {voiceNotice && <p className="small archive-record-notice" role="status">{voiceNotice}</p>}
        {voice.error && <p className="small archive-record-notice" role="alert">{voice.error}</p>}
        {exportError && <p className="small archive-record-notice" role="alert">{exportError}</p>}
        {canManage && !detail.canDelete && (
          <p id="archive-delete-unavailable" className="small muted archive-record-notice">本课程已结束，结束当前课程后可删除档案。</p>
        )}
        <div className="archive-records">
          <section className="card">
            <h2>会议信息</h2>
            <MeetingFacts record={meeting} />
          </section>
          <PlaybackMaterials key={`playback-${meeting.id}`} meetingId={meeting.id} recording={detail.recording}
            timeline={detail.playbackTimeline} transcript={detail.transcript} />
          {detail.minutes && <MinutesMaterial minutes={detail.minutes} />}
          <ArchivedQuestions key={`questions-${meeting.id}`} meetingId={meeting.id} />
          <section className="card">
            <h2>引用的课件和背景</h2>
            {detail.assets.length ? (
              <ul className="archive-materials">
                {detail.assets.map(asset => (
                  <li key={asset.id}>
                    <span>{asset.name ?? `原件 ${asset.id}`}</span>
                    <span className="small muted">
                      {asset.uses.map(purpose => purpose === 'course' ? '课件' : '背景').join(' · ')}
                      {!asset.available && ' · 原件不可读取'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : <p className="small muted archive-record-notice">本场未引用课件或背景。</p>}
          </section>
          {!!missingMaterials.length && <section className="card" aria-labelledby="archive-missing-title">
            <h2 id="archive-missing-title">缺失的会议资料</h2>
            <ul className="archive-materials">
              {missingMaterials.map(material => (
                <li key={material.kind}><span>{material.label}</span><span className="small muted">未保存</span></li>
              ))}
            </ul>
            <p className="small muted archive-record-notice">导出包包含 Excel 资料表、原始课件和 WAV 录音（如有）；缺失资料会列入资料清单。</p>
          </section>}
        </div>
        <ArchiveDialog label="确认导出会议资料" open={confirmation?.action === 'export'} onDismiss={cancelPendingAction}>
          <div className="archive-dialog-stack">
            <p>导出「{meetingTitle(meeting)}」的会议资料？</p>
            <div className="archive-dialog-actions">
              <Button data-archive-initial-focus onClick={cancelPendingAction}>取消</Button>
              <Button variant="primary" onClick={() => {
                if (confirmation?.action === 'export' && confirmation.hash === window.location.hash) void download();
                else cancelPendingAction();
              }}>确认导出</Button>
            </div>
          </div>
        </ArchiveDialog>
        <ArchiveDialog label="删除课堂记录" open={confirmation?.action === 'delete'} busy={deleting} onDismiss={cancelPendingAction}>
          <div className="archive-dialog-stack">
            <p className="archive-delete-copy">删除「{meetingTitle(meeting)}」的本地课堂记录？课件、背景和演示方案仍可复用。</p>
            {deleteError && <p className="small" role="alert">{deleteError}</p>}
            <div className="archive-dialog-actions">
              <Button disabled={deleting} data-archive-initial-focus onClick={cancelPendingAction}>取消</Button>
              <Button variant="primary" disabled={deleting} onClick={() => void remove()}>
                {deleting ? '正在删除…' : '确认删除'}
              </Button>
            </div>
          </div>
        </ArchiveDialog>
      </>}
    </>
  );
}

export function MeetingRecords({ meetingAudioBusy }: { meetingAudioBusy: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ records: MeetingArchiveSummary[] } | { error: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [voiceNotice, setVoiceNotice] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<MeetingArchiveSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [exportingId, setExportingId] = useState<string | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const canManage = useIsAdmin();
  const title = useRef<HTMLHeadingElement>(null);
  const focusOnList = useRef<string | null>(null);
  const voiceOrigin = useRef<string | null>(null);
  const voiceLookup = useRef<AbortController | null>(null);
  const voice = useVoiceCommandCapture({ scopeKey: 'archive-meetings', commandLabel: '课堂记录语音指令',
    onFinal: text => void openLatestByVoice(text) });
  const voicePending = voice.state !== 'idle' || lookingUp;

  useLayoutEffect(() => () => {
    voiceOrigin.current = null;
    voiceLookup.current?.abort();
    voiceLookup.current = null;
    exportRequest.current?.abort();
  }, []);

  useEffect(() => {
    let active = true;
    void meetingApi.history().then(records => {
      if (active) setResult({ records });
    }, error => {
      if (active) setResult({ error: meetingErrorText(error, '无法读取课堂记录，请重试。') });
    });
    return () => { active = false; };
  }, [attempt]);

  useLayoutEffect(() => {
    if (selectedId === null && focusOnList.current) {
      (document.getElementById(recordButtonId(focusOnList.current)) ?? title.current)?.focus();
      focusOnList.current = null;
    }
  }, [selectedId]);

  const records = result && 'records' in result ? result.records : [];
  const selected = records.find(record => record.id === selectedId);

  function cancelVoice() {
    voiceOrigin.current = null;
    voiceLookup.current?.abort();
    voiceLookup.current = null;
    voice.close();
    setLookingUp(false);
    setVoiceNotice('');
  }

  function openRecord(id: string) {
    cancelVoice();
    setNotice('');
    setActionError('');
    setDeleteError('');
    setPendingDelete(null);
    setSelectedId(id);
  }

  function closeDelete() {
    if (deleting) return;
    setPendingDelete(null);
    setDeleteError('');
  }

  function openDelete(record: MeetingArchiveSummary) {
    if (!canManage || !record.canDelete || exportingId) return;
    cancelVoice();
    setNotice('');
    setActionError('');
    setDeleteError('');
    setPendingDelete(record);
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete;
    setDeleting(true);
    setDeleteError('');
    setNotice('');
    setActionError('');
    try {
      await archiveApi.remove(target.id);
      setResult(previous => previous && 'records' in previous
        ? { records: previous.records.filter(record => record.id !== target.id) } : previous);
      setPendingDelete(null);
      setNotice('已删除课堂记录。');
    } catch (failure) {
      if (failure instanceof MeetingRequestError && failure.status === 404) {
        setResult(previous => previous && 'records' in previous
          ? { records: previous.records.filter(record => record.id !== target.id) } : previous);
        setPendingDelete(null);
        setNotice('这条课堂记录已不存在，列表已更新。');
      } else {
        setDeleteError(meetingErrorText(failure, '无法删除课堂记录，请重试。'));
      }
    } finally {
      setDeleting(false);
    }
  }

  async function exportRecord(record: MeetingArchiveSummary) {
    if (exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportingId(record.id);
    setNotice('');
    setActionError('');
    try {
      await archiveApi.download(record.id, controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setActionError(meetingErrorText(failure, '无法导出课堂资料，请重试。'));
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setExportingId(null);
    }
  }

  function toggleVoice() {
    if (!canManage) return;
    if (voicePending) {
      cancelVoice();
      return;
    }
    if (meetingAudioBusy) {
      setVoiceNotice('会议正在使用麦克风，请手动查看课堂记录。');
      return;
    }
    setVoiceNotice('');
    voiceOrigin.current = window.location.hash;
    voice.start();
  }

  async function openLatestByVoice(text: string) {
    const hash = voiceOrigin.current;
    voiceOrigin.current = null;
    if (hash !== window.location.hash) return;
    if (!matchesLatestMeetingRecordCommand(text)) {
      setVoiceNotice(`请说「${latestMeetingRecordCommand}」。`);
      return;
    }
    const controller = new AbortController();
    voiceLookup.current = controller;
    setLookingUp(true);
    try {
      const latestRecords = await meetingApi.history(controller.signal);
      if (voiceLookup.current !== controller || hash !== window.location.hash) return;
      setResult({ records: latestRecords });
      const latest = latestRecords[0];
      if (latest) openRecord(latest.id);
      else setVoiceNotice('暂无已结束的课堂记录。');
    } catch (error) {
      if (voiceLookup.current === controller && hash === window.location.hash) {
        setVoiceNotice(meetingErrorText(error, '无法读取最新课堂记录，请重试。'));
      }
    } finally {
      if (voiceLookup.current === controller) {
        voiceLookup.current = null;
        setLookingUp(false);
      }
    }
  }

  if (selected) return (
    <MeetingArchiveDetails key={selected.id} record={selected} meetingAudioBusy={meetingAudioBusy}
      onBack={() => {
        focusOnList.current = selected.id;
        setSelectedId(null);
      }}
      onRemoved={message => {
        focusOnList.current = selected.id;
        setResult({ records: records.filter(record => record.id !== selected.id) });
        setSelectedId(null);
        setNotice(message);
      }} />
  );

  return (
    <>
      <div className="page-head archive-heading">
        <h1 ref={title} tabIndex={-1}>课堂记录</h1>
        {canManage && <IconButton icon="mic" label={voicePending ? '取消课堂记录语音指令' : '说一条课堂记录指令'}
          aria-pressed={voicePending} aria-describedby={voicePending ? 'archive-voice-status' : undefined}
          disabled={!result} onClick={toggleVoice} onKeyDown={event => {
            if (event.key === 'Escape' && voicePending) {
              event.preventDefault();
              cancelVoice();
            }
          }} />}
      </div>
      {voicePending && <p id="archive-voice-status" className="small muted" role="status">
        {lookingUp ? '正在读取最新课堂记录…' : voice.state === 'starting' ? '正在准备本机语音…' : `请说「${latestMeetingRecordCommand}」`}
      </p>}
      {voiceNotice && <p className="small archive-record-notice" role="status">{voiceNotice}</p>}
      {voice.error && <p className="small archive-record-notice" role="alert">{voice.error}</p>}
      {notice && <p className="small muted archive-record-notice" role="status">{notice}</p>}
      {actionError && <p className="small archive-record-notice" role="alert">{actionError}</p>}
      {!result ? <p className="small muted" role="status">正在读取课堂记录…</p> : 'error' in result ? (
        <ArchiveReadError message={result.error} onRetry={() => {
          cancelVoice();
          setResult(null);
          setAttempt(previous => previous + 1);
        }} />
      ) : records.length ? (
        <ul className="archive-card-grid archive-meeting-grid" aria-label="课堂记录卡片">
          {records.map(record => {
            const date = new Date(record.endedAt ?? record.startedAt ?? 0);
            const when = record.endedAt ?? record.startedAt;
            return (
              <li key={record.id} className="archive-card-cell">
                <article className="archive-card archive-meeting-card">
                  <div className="archive-card-head">
                    <div className="archive-card-person">
                      <strong className="archive-card-name archive-meeting-name">{meetingTitle(record)}</strong>
                      <em className="archive-card-class">{record.speaker || '未填写主讲人'}</em>
                    </div>
                    {when !== null && <time className="archive-card-time" dateTime={date.toISOString()}>{meetingCardTime.format(date)}</time>}
                    {canManage && <IconButton icon="trash" className="archive-card-delete"
                      label={`删除课堂记录：${meetingTitle(record)}`}
                      title={record.canDelete ? '删除课堂记录' : '本场结束后可删除'}
                      disabled={!record.canDelete || deleting}
                      onClick={() => openDelete(record)} />}
                  </div>
                  <dl className="archive-meeting-facts">
                    <div><dt>开始</dt><dd><MeetingTime value={record.startedAt} /></dd></div>
                    <div><dt>结束</dt><dd><MeetingTime value={record.endedAt} /></dd></div>
                  </dl>
                  <div className="archive-card-foot archive-meeting-foot">
                    <span>{record.canDelete ? '已归档' : '本场结束后可删除'}</span>
                    <span className="archive-meeting-actions">
                      <button type="button" className="archive-card-action" disabled={exportingId === record.id}
                        onClick={() => void exportRecord(record)}>
                        {exportingId === record.id ? '导出中…' : '导出资料'}
                      </button>
                      <button type="button" id={recordButtonId(record.id)} className="archive-card-action archive-card-action-primary"
                        aria-label={`查看 ${meetingTitle(record)} 的课堂记录`}
                        onClick={() => openRecord(record.id)}>查看详情</button>
                    </span>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="archive-empty">
          <EmptyState>
            <Icon name="folder" />
            <h3>暂无课堂记录</h3>
            <p className="small">结束课程后可在这里查看课堂记录。</p>
          </EmptyState>
        </div>
      )}
      <ArchiveDialog label="删除课堂记录" open={pendingDelete !== null} busy={deleting} onDismiss={closeDelete}>
        {pendingDelete && <div className="archive-dialog-stack">
          <p className="archive-delete-copy">删除「{meetingTitle(pendingDelete)}」的本地课堂记录？课件、背景和演示方案仍可复用。</p>
          {deleteError && <p className="small" role="alert">{deleteError}</p>}
          <div className="archive-dialog-actions">
            <Button disabled={deleting} data-archive-initial-focus onClick={closeDelete}>取消</Button>
            <Button variant="primary" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? '正在删除…' : '确认删除'}
            </Button>
          </div>
        </div>}
      </ArchiveDialog>
    </>
  );
}
