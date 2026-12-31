import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { assetContentUrl, interactionApi, meetingErrorText, MeetingRequestError } from './meeting-api.ts';

export type VideoFollowScope = { meetingId: string; entryVersion: string; grantId: string };

export function CourseVideo({ id, name, interactive, follow, phase, onError }: {
  id: string; name: string; interactive: boolean; follow?: VideoFollowScope; phase?: MeetingPhase; onError: () => void;
}) {
  const element = useRef<HTMLVideoElement>(null);
  const pausedByBreak = useRef(false);
  const [syncError, setSyncError] = useState('');
  const meetingId = follow?.meetingId;
  const entryVersion = follow?.entryVersion;
  const grantId = follow?.grantId;

  // 课间休息/结束：暂停在当前位置，不卸载、不回到开头；继续上课恢复课间前正在播放的视频。
  useEffect(() => {
    const video = element.current;
    if (!video) return;
    if (phase === 'paused' || phase === 'ended') {
      if (!video.paused && !video.ended) {
        pausedByBreak.current = phase === 'paused';
        video.pause();
      }
      return;
    }
    if (phase === 'running' && pausedByBreak.current) {
      pausedByBreak.current = false;
      if (video.paused && !video.ended) void video.play().catch(() => undefined);
    }
  }, [phase]);

  useLayoutEffect(() => {
    const video = element.current;
    setSyncError('');
    if (!video || !meetingId || !entryVersion || !grantId) return;
    const controller = new AbortController();
    let sourceId = crypto.randomUUID();
    let sequence = 0;
    let released = false;
    let running = !video.paused && !video.ended && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;

    const publish = (release = false) => {
      if (released || (release && sequence === 0)) return;
      released = release;
      const sentSequence = ++sequence;
      const sentSource = sourceId;
      const signal = release ? new AbortController().signal : controller.signal;
      const isLatest = () => !controller.signal.aborted && !released && sourceId === sentSource && sequence === sentSequence;
      void interactionApi.videoPlayback(meetingId, {
        entryVersion, assetId: id, grantId, sourceId, sequence: sentSequence, release,
        position: Math.max(0, video.currentTime),
        playing: !release && running && !video.paused && !video.ended && !video.seeking,
      }, signal).then(() => {
        if (isLatest()) setSyncError('');
      }).catch((error: unknown) => {
        if (!isLatest()) return;
        if (error instanceof MeetingRequestError && error.code === 'VIDEO_PLAYBACK_STALE') {
          sourceId = crypto.randomUUID();
          sequence = 0;
        }
        setSyncError(meetingErrorText(error, '手机视频同步中断，正在重试。'));
      });
    };

    const sample = () => publish();
    const start = () => { running = true; sample(); };
    const stop = () => { running = false; sample(); };
    const release = () => publish(true);
    const restore = () => {
      if (!released) return;
      released = false;
      sourceId = crypto.randomUUID();
      sequence = 0;
      running = !video.paused && !video.ended && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
      if (video.readyState >= HTMLMediaElement.HAVE_METADATA) sample();
    };
    const listeners: [string, () => void][] = [
      ['loadedmetadata', sample], ['playing', start], ['pause', stop], ['ended', stop],
      ['waiting', stop], ['seeking', sample], ['seeked', sample],
    ];
    for (const [event, listener] of listeners) video.addEventListener(event, listener);
    window.addEventListener('pagehide', release);
    window.addEventListener('pageshow', restore);
    const timer = window.setInterval(() => {
      if (video.readyState >= HTMLMediaElement.HAVE_METADATA) sample();
    }, 2_000);
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) sample();

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', release);
      window.removeEventListener('pageshow', restore);
      for (const [event, listener] of listeners) video.removeEventListener(event, listener);
      release();
      controller.abort();
    };
  }, [id, meetingId, entryVersion, grantId]);

  return <>
    <video ref={element} className="course-media" src={assetContentUrl(id)} controls={interactive} aria-label={name}
      playsInline preload="metadata" onError={onError} />
    {syncError && <p className="course-video-sync-error" role="status">{syncError}</p>}
  </>;
}
