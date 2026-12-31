import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const player = readFileSync(new URL('./course-media-player.tsx', import.meta.url), 'utf8');
const video = readFileSync(new URL('./course-video.tsx', import.meta.url), 'utf8');
const audio = readFileSync(new URL('./course-audio.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('./course-panel.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('./meeting-canvas.css', import.meta.url), 'utf8');
const api = readFileSync(new URL('./meeting-api.ts', import.meta.url), 'utf8');
const stage = readFileSync(new URL('../stage/stage-page.tsx', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../admin/admin-page.tsx', import.meta.url), 'utf8');

test('课件音视频共享播放器：自绘控件、按快照对齐、两端都可操作', () => {
  assert.ok(player.includes('playbackPositionMs') && player.includes('CourseMediaControls'), '共享时钟推算与自绘控件');
  assert.ok(player.includes('onPointerUp={api.commit}'), '拖动结束才上报定位，避免每个像素都发命令');
  assert.ok(video.includes('controls={interactive && !controllable}'), '可播控时替换原生控件');
  assert.ok(video.includes('CourseMediaControls api={media} variant="video"'), '视频自绘控制条');
  assert.ok(audio.includes('course-audio-play') && audio.includes('CourseMediaControls api={media} variant="audio"'),
    '音频使用自绘居中播放器');
  assert.ok(panel.includes('phase === \'ended\' ? undefined : onPlayback'), '结束态不再写入共享播放状态');
  assert.ok(panel.includes('<CourseAudio'), '音频课件接入播放器');
  assert.ok(player.includes("const locked = phase === 'paused' || phase === 'ended'"), '课间/结束锁定本地播控');
  assert.ok(player.includes('disabled={api.locked}') && player.includes('disabled={!duration || api.locked}'),
    '锁定时播放键与进度条禁用');
  assert.ok(audio.includes('disabled={media.locked}') && audio.includes('课间休息中，暂不能播放课件'),
    '音频课间禁用并提示原因');
  assert.ok(video.includes('is-locked') && video.includes('课间休息中，暂不能播放课件'), '视频课间禁用并提示原因');
  assert.ok(api.includes('/course-playback'), '讲台走 PATCH /course-playback');
  assert.ok(stage.includes('setCoursePlayback') && stage.includes('onCoursePlayback={reportCoursePlayback}'), '讲台上报播放状态');
  assert.ok(admin.includes("action: 'course-playback'") && admin.includes('onCoursePlayback='), '控台走命令队列上报');
});

test('控台画布档课程节点播控抬到覆盖层之上，控件尺寸按画布缩放反算', () => {
  assert.match(css, /\.canvas-node\[data-module='course'\]:has\(\.canvas-node-target\) \.canvas-node-content \{ z-index: 2; pointer-events: none; \}/);
  assert.match(css, /\.canvas-node\[data-module='course'\]:has\(\.canvas-node-target\) \.course-media-controls,/);
  assert.match(css, /\.course-media-controls \{[^}]*font-size: calc\(var\(--canvas-control-scale, 1\) \* 12px\)/);
  assert.match(css, /\.course-audio-play \{/);
});
