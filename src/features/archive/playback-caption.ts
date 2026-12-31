import type { CaptionSegment } from '../../contracts/captions.ts';
import { recordingLimits, type RecordingPlaybackSpan } from '../../contracts/recording.ts';

function lastStartingAtOrBefore<T>(items: readonly T[], position: number, start: (item: T) => number): T | undefined {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (start(items[middle]) <= position) low = middle + 1;
    else high = middle;
  }
  return items[low - 1];
}

export function playbackCaptionId(currentTime: number, timeline: readonly RecordingPlaybackSpan[], captions: readonly CaptionSegment[]): string | null {
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;
  const frame = Math.round(currentTime * recordingLimits.sampleRate);
  if (!Number.isSafeInteger(frame)) return null;
  // The archive supplies spans and finalized cues in start order.
  const span = lastStartingAtOrBefore(timeline, frame, item => item.playbackStartFrame);
  if (!span || frame >= span.playbackEndFrame) return null;
  const meetingMs = span.meetingStartMs + (frame - span.playbackStartFrame) * 1_000 / recordingLimits.sampleRate;
  const caption = lastStartingAtOrBefore(captions, meetingMs, item => item.startMs);
  return caption && meetingMs < caption.endMs ? caption.id : null;
}
