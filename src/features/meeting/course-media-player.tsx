import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import type { CoursePlaybackState, MeetingPhase } from '../../contracts/meeting.ts';

export type CourseMediaCommand = (playing: boolean, positionMs: number) => void;

export interface CourseMediaSync {
  /** 共享播放状态（来自会议快照）。 */
  playback?: CoursePlaybackState | null;
  /** 客户端与服务端时钟差（服务端时间 - 本地时间）。 */
  clockOffset?: number;
  /** 本端发起播放/暂停/定位时上报；未提供则不可操作（回退原生控件）。 */
  onCommand?: CourseMediaCommand;
}

export interface CourseMediaState {
  time: number;
  duration: number;
  paused: boolean;
  volume: number;
  muted: boolean;
  /** 远端发起的播放被浏览器自动播放策略拦截：提示本端点一下即可。 */
  blocked: boolean;
}

export interface CourseMediaApi {
  media: CourseMediaState;
  /** 课间/结束冻结：本地不允许播放、暂停或定位，避免「点了没反应」又把 playing 写回共享状态。 */
  locked: boolean;
  toggle: () => void;
  seek: (seconds: number) => void;
  commit: () => void;
  toggleMute: () => void;
  changeVolume: (value: number) => void;
}

const initialMediaState: CourseMediaState = {
  time: 0, duration: Number.NaN, paused: true, volume: 1, muted: false, blocked: false,
};
/** 播放中两端位置差超过该阈值（秒）才跳转，避免网络往返造成的抖动。 */
const playingSeekThresholdSeconds = 0.6;
/** 暂停时两端的定位需要更精确地对齐。 */
const pausedSeekThresholdSeconds = 0.25;

/** 按服务端时钟推算当前播放位置（毫秒）。 */
export function playbackPositionMs(playback: CoursePlaybackState, clockOffset: number, now = Date.now()) {
  return playback.playing ? playback.positionMs + Math.max(0, now + clockOffset - playback.updatedAt) : playback.positionMs;
}

export function formatMediaTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * 课件音频/视频共享播放：本端操作立即生效并上报，远端状态（含另一端的操作与课间冻结）按快照对齐。
 * 只由 UI 控件上报，不监听元素事件回传，避免两端来回触发。
 */
export function useCourseMedia(
  ref: RefObject<HTMLMediaElement | null>,
  assetId: string,
  phase: MeetingPhase | undefined,
  sync: CourseMediaSync,
): CourseMediaApi {
  const { playback, clockOffset = 0, onCommand } = sync;
  const [media, setMedia] = useState<CourseMediaState>(initialMediaState);
  const [ready, setReady] = useState(false);
  const commandRef = useRef(onCommand);
  commandRef.current = onCommand;
  const syncRef = useRef({ playback, clockOffset, phase, assetId });
  syncRef.current = { playback, clockOffset, phase, assetId };
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  // 每次播放/暂停意图递增；play() 异步落定后只有最新意图才能上报，避免快速连点造成命令乱序。
  const toggleIntent = useRef(0);
  const locked = phase === 'paused' || phase === 'ended';
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  // 媒体元素事件 → 本地 UI 状态（进度、时长、播放态、音量）。
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const reflect = () => {
      setMedia(previous => ({
        ...previous,
        time: Number.isFinite(element.currentTime) ? element.currentTime : previous.time,
        duration: Number.isFinite(element.duration) ? element.duration : previous.duration,
        paused: element.paused,
        volume: element.volume,
        muted: element.muted,
      }));
    };
    const onReady = () => { setReady(true); reflect(); };
    const onEnded = () => {
      reflect();
      const current = syncRef.current;
      if (current.playback?.playing && current.playback.assetId === current.assetId) {
        const positionMs = Number.isFinite(element.duration) ? element.duration * 1000 : element.currentTime * 1000;
        commandRef.current?.(false, positionMs);
      }
    };
    const events: [string, () => void][] = [
      ['loadedmetadata', onReady], ['durationchange', onReady], ['timeupdate', reflect],
      ['play', reflect], ['pause', reflect], ['seeked', reflect], ['volumechange', reflect],
      ['ended', onEnded],
    ];
    for (const [event, listener] of events) element.addEventListener(event, listener);
    if (element.readyState >= HTMLMediaElement.HAVE_METADATA) onReady();
    return () => {
      for (const [event, listener] of events) element.removeEventListener(event, listener);
    };
  }, [ref]);

  const revision = playback?.revision ?? -1;
  const playing = playback?.playing ?? false;
  const playbackAssetId = playback?.assetId ?? null;
  const positionMs = playback?.positionMs ?? 0;
  const updatedAt = playback?.updatedAt ?? 0;

  // 快照对齐：仅当共享状态版本、播放态、位置、阶段或时钟偏移变化时执行。
  useEffect(() => {
    const element = ref.current;
    const current = playbackRef.current;
    if (!element || !ready || !current || current.assetId !== assetId) return;
    const frozen = phase === 'paused' || phase === 'ended';
    const active = current.playing && !frozen;
    const targetMs = active ? playbackPositionMs(current, clockOffset) : current.positionMs;
    const target = targetMs / 1000;
    const duration = Number.isFinite(element.duration) ? element.duration : Infinity;
    const clamped = Math.min(Math.max(0, target), duration);
    const threshold = active ? playingSeekThresholdSeconds : pausedSeekThresholdSeconds;
    const endedAtStart = element.ended && clamped < duration - 1;
    if (Math.abs(element.currentTime - clamped) > threshold || endedAtStart) {
      try { element.currentTime = clamped; } catch { /* 元数据未就绪时忽略，等下次对齐 */ }
    }
    if (active) {
      if (element.paused) {
        void element.play().then(() => {
          setMedia(previous => previous.blocked ? { ...previous, blocked: false } : previous);
        }).catch(() => {
          // 浏览器自动播放策略拦截了远端发起的播放：提示本端点一下画面/按钮。
          setMedia(previous => previous.blocked ? previous : { ...previous, blocked: true });
        });
      }
    } else if (!element.paused) {
      element.pause();
    }
  }, [ref, ready, assetId, phase, revision, playing, playbackAssetId, positionMs, updatedAt, clockOffset]);

  const toggle = useCallback(() => {
    const element = ref.current;
    if (!element || !commandRef.current || lockedRef.current) return;
    const intent = ++toggleIntent.current;
    if (element.paused || element.ended) {
      if (element.ended) {
        try { element.currentTime = 0; } catch { /* 忽略 */ }
      }
      const positionMs = element.currentTime * 1000;
      void element.play().then(() => {
        if (toggleIntent.current !== intent) return;
        setMedia(previous => ({ ...previous, paused: false, blocked: false }));
        commandRef.current?.(true, positionMs);
      }).catch(() => {
        if (toggleIntent.current !== intent) return;
        setMedia(previous => ({ ...previous, blocked: true }));
      });
    } else {
      element.pause();
      setMedia(previous => ({ ...previous, paused: true }));
      commandRef.current?.(false, element.currentTime * 1000);
    }
  }, [ref]);

  const seek = useCallback((seconds: number) => {
    const element = ref.current;
    if (!element || lockedRef.current) return;
    const duration = Number.isFinite(element.duration) ? element.duration : seconds;
    const next = Math.min(Math.max(0, seconds), duration);
    try { element.currentTime = next; } catch { /* 忽略 */ }
    setMedia(previous => ({ ...previous, time: next }));
  }, [ref]);

  const commit = useCallback(() => {
    const element = ref.current;
    if (!element || !commandRef.current || lockedRef.current) return;
    commandRef.current(!element.paused && !element.ended, element.currentTime * 1000);
  }, [ref]);

  const toggleMute = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    element.muted = !element.muted;
    setMedia(previous => ({ ...previous, muted: element.muted }));
  }, [ref]);

  const changeVolume = useCallback((value: number) => {
    const element = ref.current;
    if (!element) return;
    const next = Math.min(1, Math.max(0, value));
    element.volume = next;
    element.muted = next === 0;
    setMedia(previous => ({ ...previous, volume: next, muted: element.muted }));
  }, [ref]);

  return { media, locked, toggle, seek, commit, toggleMute, changeVolume };
}

/** 自绘播控条：进度/时间/音量；视频额外带小播放按钮，音频用卡片自带大按钮。 */
export function CourseMediaControls({ api, variant }: { api: CourseMediaApi; variant: 'audio' | 'video' }) {
  const { media } = api;
  const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
  const progress = duration > 0 ? Math.min(1, Math.max(0, media.time / duration)) : 0;
  const volume = media.muted ? 0 : media.volume;
  return (
    <div className={'course-media-controls course-media-controls--' + variant}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      {variant === 'video' && (
        <button type="button" className="course-media-button course-media-toggle" disabled={api.locked}
          aria-label={media.paused ? '播放' : '暂停'} title={api.locked ? '课间休息中不能播放' : media.paused ? '播放' : '暂停'}
          onClick={api.toggle}>
          <Icon name={media.paused ? 'play' : 'pause'} />
        </button>
      )}
      <span className="course-media-time" aria-hidden="true">{formatMediaTime(media.time)}</span>
      <input type="range" className="course-media-seek" aria-label="播放进度" min={0} max={1000} step={1}
        value={Math.round(progress * 1000)} disabled={!duration || api.locked}
        style={{ '--media-progress': progress } as CSSProperties}
        onChange={event => api.seek((Number(event.currentTarget.value) / 1000) * duration)}
        onPointerUp={api.commit} onKeyUp={api.commit} onBlur={api.commit} />
      <span className="course-media-time" aria-hidden="true">{formatMediaTime(duration)}</span>
      <button type="button" className="course-media-button course-media-mute"
        aria-label={volume > 0 ? '静音' : '取消静音'} title={volume > 0 ? '静音' : '取消静音'} onClick={api.toggleMute}>
        <Icon name={volume > 0 ? 'volume' : 'mute'} />
      </button>
      <input type="range" className="course-media-volume" aria-label="音量" min={0} max={100} step={5}
        value={Math.round(volume * 100)} style={{ '--media-progress': volume } as CSSProperties}
        onChange={event => api.changeVolume(Number(event.currentTarget.value) / 100)} />
    </div>
  );
}
