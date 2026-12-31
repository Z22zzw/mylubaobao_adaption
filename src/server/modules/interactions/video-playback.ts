import type { ParticipantVideoPlayback, VideoPlaybackSample } from '../../../contracts/interaction.ts';
import { InteractionError } from './interaction-store.ts';

const leaseMs = 8_000;
const maxPublishers = 4_096;
export const maxVideoPosition = 7 * 24 * 60 * 60;

type Publisher = Pick<VideoPlaybackSample, 'sourceId' | 'sequence' | 'position' | 'playing'> & { receivedAt: number };

function stale(): never {
  throw new InteractionError(409, 'VIDEO_PLAYBACK_STALE', '该视频发布状态已失效。');
}

export function createVideoPlayback(now: () => number) {
  // Keep admitted IDs until the entry closes so delayed requests cannot reopen retired leases.
  const admitted = new Set<string>();
  let publisher: Publisher | undefined;
  let pausedPosition = 0;

  function publish({ sourceId, sequence, position, playing, release }: VideoPlaybackSample) {
    const receivedAt = now();
    if (publisher?.sourceId === sourceId) {
      if (sequence <= publisher.sequence) stale();
      if (release) {
        pausedPosition = position;
        publisher = undefined;
        return;
      }
    } else {
      if (admitted.has(sourceId)) stale();
      if (!release && publisher && receivedAt - publisher.receivedAt < leaseMs) {
        throw new InteractionError(409, 'VIDEO_PLAYBACK_OWNED', '另一现场预览正在同步当前视频。');
      }
      if (admitted.size >= maxPublishers) {
        throw new InteractionError(409, 'VIDEO_PLAYBACK_CAPACITY', '本次入口的视频同步会话已达上限，请重新开启局域网入口。');
      }
      admitted.add(sourceId);
      if (release) return;
    }
    publisher = { sourceId, sequence, position, playing, receivedAt };
  }

  return {
    publish,
    read(): ParticipantVideoPlayback {
      if (!publisher) return { position: pausedPosition, playing: false };
      const elapsed = Math.max(0, now() - publisher.receivedAt);
      return {
        position: publisher.playing
          ? Math.min(maxVideoPosition, publisher.position + Math.min(elapsed, leaseMs) / 1_000)
          : publisher.position,
        playing: publisher.playing && elapsed < leaseMs,
      };
    },
    reset() {
      publisher = undefined;
      pausedPosition = 0;
    },
  };
}
