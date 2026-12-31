import { useEffect, useState } from 'react';
import type { DanmakuPlayback } from '../../contracts/interaction.ts';
import type { Surface } from '../../contracts/layout.ts';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { interactionApi } from './meeting-api.ts';
import { adaptiveDelay } from './adaptive-poll.ts';
import { isRealtimeConnected, subscribeRealtime } from './realtime-client.ts';

type Sample = { surface: Surface; playback: DanmakuPlayback; receivedAt: number };

export function useDanmakuPlayback(meetingId: string, surface: Surface, phase: MeetingPhase, visible: boolean) {
  const enabled = visible && (phase === 'running' || phase === 'paused');
  const [sample, setSample] = useState<Sample | null>(null);

  useEffect(() => {
    if (!enabled) {
      setSample(null);
      return;
    }
    const controller = new AbortController();
    let timer: number;

    async function refresh() {
      const started = performance.now();
      try {
        const { playback } = await interactionApi.danmaku(meetingId, surface, controller.signal);
        if (!controller.signal.aborted) {
          setSample(playback ? { surface, playback, receivedAt: performance.now() } : null);
        }
      } catch {
        if (!controller.signal.aborted) setSample(null);
      } finally {
        const rtt = performance.now() - started;
        const base = isRealtimeConnected(meetingId) ? 5_000 : 400;
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, adaptiveDelay(base, rtt));
      }
    }

    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [meetingId, surface, phase, enabled]);

  // 实时推送：新弹幕 / 暂停状态变化立即更新，客户端按收到时刻本地推进动画进度。
  useEffect(() => {
    if (!enabled) return;
    return subscribeRealtime(meetingId, 'danmaku', message => {
      if (!message.danmaku) return;
      const playback = message.danmaku[surface] ?? null;
      setSample(playback ? { surface, playback, receivedAt: performance.now() } : null);
    });
  }, [meetingId, surface, enabled]);

  if (!enabled || sample?.surface !== surface) return null;
  const { playback } = sample;
  const sinceSample = playback.paused ? 0 : performance.now() - sample.receivedAt;
  return { ...playback, elapsedMs: Math.min(playback.durationMs, playback.elapsedMs + sinceSample) };
}
