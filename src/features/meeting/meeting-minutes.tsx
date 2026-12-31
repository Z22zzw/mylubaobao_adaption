import { useEffect, useRef, useState } from 'react';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import type { MeetingMinutes } from '../../contracts/meeting-minutes.ts';
import { meetingErrorText, minutesApi } from './meeting-api.ts';
import { isRealtimeConnected, subscribeRealtime } from './realtime-client.ts';

export function useMeetingMinutes(meetingId: string, phase: MeetingPhase, initial?: MeetingMinutes) {
  const [state, setState] = useState<MeetingMinutes | null>(initial ?? null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const latest = await minutesApi.read(meetingId, controller.signal);
        if (controller.signal.aborted || writing.current) return;
        if (latest.meetingId !== meetingId) throw new Error('纪要状态与当前会议不一致。');
        setState(latest);
        setReadError('');
        if (phase !== 'ended' || (latest.enabled && ['waiting', 'updating', 'ready', 'finalizing'].includes(latest.status))) {
          timer = setTimeout(() => void refresh(), isRealtimeConnected(meetingId) ? 5_000 : 2_000);
        }
      } catch (error) {
        if (!controller.signal.aborted) setReadError(meetingErrorText(error, '无法读取课堂纪要，请重试。'));
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [meetingId, phase, attempt, busy]);

  // 实时推送：纪要草稿 / 阶段 / 成文总结逐行落库后立即更新（不再等 2s 轮询）。
  useEffect(() => {
    return subscribeRealtime(meetingId, 'minutes', message => {
      const latest = message.minutes;
      if (!latest || writing.current || latest.meetingId !== meetingId) return;
      setState(latest);
      setReadError('');
    });
  }, [meetingId]);

  async function change(request: () => Promise<MeetingMinutes>) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setActionError('');
    try {
      setState(await request());
      setReadError('');
    } catch (error) {
      setActionError(meetingErrorText(error, '纪要操作未得到确认，请检查连接后重试。'));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return {
    state, readError, actionError, busy,
    configure: (providerId: string | null) => change(() => minutesApi.configure(meetingId, providerId)),
    retry: () => change(() => minutesApi.retry(meetingId)),
    retryRead: () => {
      setReadError('');
      setAttempt(current => current + 1);
    },
  };
}
