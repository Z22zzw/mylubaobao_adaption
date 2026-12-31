import { useEffect, useRef, useState } from 'react';
import type { CaptionState } from '../../contracts/captions.ts';
import { captionApi } from './meeting-api.ts';
import { adaptiveDelay } from './adaptive-poll.ts';
import { isRealtimeConnected, subscribeRealtime } from './realtime-client.ts';

/**
 * 只读字幕流：给不负责采音的页面（管理后台实时大屏）跟随本场实时字幕。
 * 用独立 observer ownerId 只查询状态，不占麦克风、不参与采集权竞争。
 * 实时推送连通时由推送直接上屏；未连通时退回自适应轮询兜底。
 */
export function useCaptionFeed(meetingId: string | null | undefined, active: boolean, intervalMs = 600) {
  const ownerId = useRef(crypto.randomUUID());
  const [captions, setCaptions] = useState<CaptionState | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!meetingId || !active) {
      setCaptions(null);
      return;
    }
    const id = meetingId;
    let alive = true;
    let timer: number;
    async function readOnce() {
      try {
        const next = await captionApi.status(id, ownerId.current);
        if (alive) setCaptions(next);
      } catch {
        // 断网或过渡态保留上一帧，下一轮继续。
      }
    }
    async function poll() {
      const started = performance.now();
      await readOnce();
      const rtt = performance.now() - started;
      if (alive) timer = window.setTimeout(poll, adaptiveDelay(isRealtimeConnected(id) ? 5_000 : intervalMs, rtt));
    }
    refreshRef.current = () => { if (alive) void readOnce(); };
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, active, intervalMs]);
  useEffect(() => {
    if (!meetingId || !active) return;
    return subscribeRealtime(meetingId, 'captions', message => {
      if (message.captions) setCaptions(message.captions);
      else refreshRef.current();
    });
  }, [meetingId, active]);
  return captions;
}
