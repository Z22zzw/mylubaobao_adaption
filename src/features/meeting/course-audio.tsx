import { useRef } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import type { MeetingPhase } from '../../contracts/meeting.ts';
import { assetContentUrl } from './meeting-api.ts';
import { CourseMediaControls, useCourseMedia, type CourseMediaSync } from './course-media-player.tsx';

/** 音频课件：画布节点内居中的自绘播放器（大播放按钮 + 文件名 + 进度/时间/音量）。 */
export function CourseAudio({ id, name, phase, onError, playback, clockOffset, onCommand }: {
  id: string; name: string; phase?: MeetingPhase; onError: () => void;
} & CourseMediaSync) {
  const element = useRef<HTMLAudioElement>(null);
  const media = useCourseMedia(element, id, phase, { playback, clockOffset, onCommand });
  return (
    <div className="course-audio">
      <audio ref={element} src={assetContentUrl(id)} preload="metadata" onError={onError} aria-label={name} />
      <button type="button" className="course-audio-play" disabled={media.locked}
        aria-label={media.media.paused ? '播放音频' : '暂停音频'}
        title={media.locked ? '课间休息中不能播放' : media.media.paused ? '播放' : '暂停'} onClick={media.toggle}>
        <Icon name={media.media.paused ? 'play' : 'pause'} />
      </button>
      <div className="course-audio-label" title={name}>{name}</div>
      <CourseMediaControls api={media} variant="audio" />
      {media.locked && <span className="course-media-hint" role="status">课间休息中，暂不能播放课件</span>}
      {media.media.blocked && <span className="course-media-hint" role="status">点击播放按钮开始播放</span>}
    </div>
  );
}
