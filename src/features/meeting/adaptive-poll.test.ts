import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { adaptiveDelay } from './adaptive-poll.ts';

test('本机毫秒级 RTT 时轮询间隔保持基准值不变', () => {
  assert.equal(adaptiveDelay(200, 3), 200);
  assert.equal(adaptiveDelay(50, 2), 50);
  assert.equal(adaptiveDelay(1_000, 5), 1_000);
  assert.equal(adaptiveDelay(400, 0), 400);
  assert.equal(adaptiveDelay(600, Number.NaN), 600);
});

test('慢通道按实测 RTT 放宽间隔并设上限', () => {
  assert.equal(adaptiveDelay(200, 700), 1_400);
  assert.equal(adaptiveDelay(50, 700), 1_400);
  assert.equal(adaptiveDelay(1_000, 700), 1_400);
  assert.equal(adaptiveDelay(1_200, 500), 1_200);
  assert.equal(adaptiveDelay(400, 3_000), 5_000);
});

test('实时通道快速重连，高频命令乐观更新且不锁界面', () => {
  const client = readFileSync(new URL('./realtime-client.ts', import.meta.url), 'utf8');
  assert.match(client, /Math\.min\(1_000, 100 \* 2 \*\*/, '长轮询断开后 1 秒内重连，不退化到 5 秒');

  const session = readFileSync(new URL('./use-meeting-session.ts', import.meta.url), 'utf8');
  assert.match(session, /action\.action === 'course-page'/, '翻页乐观更新');
  assert.match(session, /action\.action === 'course-playback'/, '课件音视频播控乐观更新');
  assert.match(session, /updatedAt: serverNow/, '乐观播控写当前服务端时间，不用陈旧快照 serverTime');
  assert.doesNotMatch(session, /updatedAt: snapshot\.serverTime/, '不再用快照时间推算播放位置');
  assert.match(session, /value\.revision < before\.revision/, '乱序旧快照不回退已确认状态');
  assert.match(session, /action\.action === 'set-stage-scene'/, '画面档位乐观更新');
  assert.match(session, /isMeetingLifecycleAction\(action\.action\)/, '仅生命周期命令冻结编辑');
  assert.doesNotMatch(session, /JSON\.stringify\(next\?\.minutesView \?\? null\)/, '快照比较不再全量序列化纪要视图');
});

test('课件页图与目录走持久化缓存，控台刷新不重拉', () => {
  const api = readFileSync(new URL('./meeting-api.ts', import.meta.url), 'utf8');
  assert.match(api, /isImmutableAssetPath/, '不可变课件内容与页图识别');
  assert.match(api, /cache: isImmutableAssetPath\(path\) \? 'force-cache' : 'no-store'/, '放行浏览器强缓存');
  assert.match(api, /assetsCache/, '课件目录短时缓存');
  const strip = readFileSync(new URL('../admin/admin-course-strip.tsx', import.meta.url), 'utf8');
  assert.match(strip, /peekCoursePage/, '首屏先命中模块级页图缓存');
  assert.match(strip, /loadCoursePage/, '未命中走共享缓存请求');
  assert.doesNotMatch(strip, /meetingApi\.pagePreview/, '不再绕过共享缓存直接请求');
});
