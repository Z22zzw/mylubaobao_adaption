import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CaptionSegment } from '../../contracts/captions.ts';
import { recordingLimits, type RecordingPlaybackSpan } from '../../contracts/recording.ts';
import { playbackCaptionId } from './playback-caption.ts';

const timeline: RecordingPlaybackSpan[] = [
  { playbackStartFrame: 0, playbackEndFrame: 16_000, meetingStartMs: 2_000 },
  { playbackStartFrame: 16_000, playbackEndFrame: 32_000, meetingStartMs: 5_000 },
];
const captions: CaptionSegment[] = [
  { id: 'before', startMs: 0, endMs: 2_000, text: '尚未开始录音' },
  { id: 'first', startMs: 2_000, endMs: 2_200, text: '首句' },
  { id: 'last-in-span', startMs: 2_900, endMs: 3_000, text: '片段尾句' },
  { id: 'gap', startMs: 3_000, endMs: 5_000, text: '录音缺段内的字幕' },
  { id: 'resumed', startMs: 5_000, endMs: 5_100, text: '恢复录音' },
  { id: 'end', startMs: 6_000, endMs: 6_200, text: '录音已经结束' },
];

test('maps late starts and skips meeting gaps on the concatenated WAV timeline', () => {
  assert.equal(playbackCaptionId(0, timeline, captions), 'first');
  assert.equal(playbackCaptionId(0.2, timeline, captions), null);
  assert.equal(playbackCaptionId(0.99, timeline, captions), 'last-in-span');
  assert.equal(playbackCaptionId(1, timeline, captions), 'resumed');
  assert.equal(playbackCaptionId(1.1, timeline, captions), null);
  assert.equal(playbackCaptionId(2, timeline, captions), null);
});

test('uses nearest WAV sample and half-open boundaries for spans and captions', () => {
  const atFrame = (position: number) => position / recordingLimits.sampleRate;
  assert.equal(playbackCaptionId(atFrame(3_199.49), timeline, captions), 'first');
  assert.equal(playbackCaptionId(atFrame(3_199.51), timeline, captions), null);
  assert.equal(playbackCaptionId(atFrame(15_999.49), timeline, captions), 'last-in-span');
  assert.equal(playbackCaptionId(atFrame(15_999.51), timeline, captions), 'resumed');
});

test('does not guess a caption for invalid times, missing maps, or unmapped playback ranges', () => {
  for (const time of [-0.00001, NaN, Infinity, Number.MAX_VALUE, 3]) {
    assert.equal(playbackCaptionId(time, timeline, captions), null);
  }
  assert.equal(playbackCaptionId(0, [], captions), null);
  assert.equal(playbackCaptionId(0, timeline, []), null);
  const sparse = [timeline[0], { ...timeline[1], playbackStartFrame: 17_000 }];
  assert.equal(playbackCaptionId(1.01, sparse, captions), null);
});
