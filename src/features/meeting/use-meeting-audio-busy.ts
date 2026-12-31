import { useEffect, useRef, useState } from 'react';
import { captionApi, meetingApi, recordingApi } from './meeting-api.ts';

/**
 * 档案库等非会议页：只读观察当前会议是否正占用麦克风（录音或字幕），不启动任何采集。
 * 与采集端各自的 ownerId 隔离，仅用于决定能否开启语音指令等页面能力。
 */
export function useMeetingAudioBusy(enabled: boolean) {
  const ownerId = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setBusy(false);
      return;
    }
    let alive = true;
    let timer: number;
    async function poll() {
      try {
        const current = await meetingApi.current();
        const [recording, captions] = await Promise.all([
          recordingApi.status(current.id, ownerId.current).catch(() => null),
          captionApi.status(current.id, ownerId.current).catch(() => null),
        ]);
        if (!alive) return;
        const recordingBusy = recording?.meetingId === current.id && (recording.status === 'recording' || recording.status === 'paused');
        const captionsBusy = captions?.meetingId === current.id &&
          (captions.status === 'starting' || captions.status === 'active' || captions.status === 'finishing');
        setBusy(recordingBusy || captionsBusy);
      } catch {
        // 读取失败按未占用处理，下一轮继续。
      } finally {
        if (alive) timer = window.setTimeout(poll, 2_000);
      }
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [enabled]);
  return busy;
}
