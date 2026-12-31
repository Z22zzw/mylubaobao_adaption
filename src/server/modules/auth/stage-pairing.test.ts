import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStageCaptureTokens, createStagePairLimiter, normalizeStageCode, stageAllowedRoute, stageCaptureRoute } from './stage-pairing.ts';

test('讲台配对码规范化：忽略大小写、空格与连字符，字符集不含易混字符', () => {
  assert.equal(normalizeStageCode('ab c-d2'), null, '有效字符只有 5 位');
  assert.equal(normalizeStageCode('k7m2-q9'), 'K7M2Q9');
  assert.equal(normalizeStageCode(' K7M 2Q9 '), 'K7M2Q9');
  assert.equal(normalizeStageCode('K7M2Q'), null, '长度不足');
  assert.equal(normalizeStageCode('K7M2Q99'), null, '长度超出');
  assert.equal(normalizeStageCode('K7M2Q0'), null, '不含数字 0');
  assert.equal(normalizeStageCode('K7M2QI'), null, '不含字母 I');
  assert.equal(normalizeStageCode('K7M2QL'), null, '不含字母 L');
  assert.equal(normalizeStageCode(123456), null, '非字符串');
  assert.equal(normalizeStageCode(''), null);
});

test('讲台会话白名单：放行放映/采音/字幕上传，拒绝管理写操作与其他设置', () => {
  const id = '0d7e4a52-1f4e-4d24-9a4e-6d1a2b3c4d5e';
  const allowed: [string, string][] = [
    ['GET', '/api/settings/preferences'],
    ['GET', '/api/meetings/current'],
    ['GET', '/api/meetings/previous'],
    ['GET', '/api/assets'],
    ['GET', '/api/assets/' + id + '/content'],
    ['GET', '/api/assets/' + id + '/pdf-preview'],
    ['GET', '/api/assets/' + id + '/word-preview'],
    ['GET', '/api/interaction/interfaces'],
    ['GET', '/api/assignment-stream/' + id],
    ['GET', '/api/meetings/' + id + '/recording'],
    ['POST', '/api/stage/claim'],
    ['POST', '/api/stage/heartbeat'],
    ['POST', '/api/stage/release'],
    ['POST', '/api/meetings/' + id + '/recording/start'],
    ['POST', '/api/meetings/' + id + '/recording/heartbeat'],
    ['POST', '/api/meetings/' + id + '/recording/takeover'],
    ['POST', '/api/meetings/' + id + '/recording/stop'],
    ['PUT', '/api/meetings/' + id + '/recording/chunks/12'],
    ['GET', '/api/meetings/' + id + '/captions'],
    ['POST', '/api/meetings/' + id + '/captions/start'],
    ['POST', '/api/meetings/' + id + '/captions/stop'],
    ['POST', '/api/meetings/' + id + '/captions/takeover'],
    ['PUT', '/api/meetings/' + id + '/captions/frames/3'],
    ['GET', '/api/meetings/' + id + '/interaction/entry'],
    ['GET', '/api/meetings/' + id + '/interaction/public-entry'],
    ['GET', '/api/meetings/' + id + '/interaction/display'],
    ['GET', '/api/meetings/' + id + '/interaction/danmaku'],
    ['GET', '/api/meetings/' + id + '/interaction/questions'],
    ['GET', '/api/meetings/' + id + '/interaction/reflections'],
    ['GET', '/api/meetings/' + id + '/interaction/frequent'],
    ['GET', '/api/meetings/' + id + '/interaction/frequent/5/sources'],
    ['GET', '/api/meetings/' + id + '/interaction/qr'],
    ['GET', '/api/meetings/' + id + '/interaction/public-qr'],
    ['PATCH', '/api/meetings/' + id + '/interaction/video-playback'],
    ['PATCH', '/api/meetings/' + id + '/course-page'],
    ['PATCH', '/api/meetings/' + id + '/course-playback'],
  ];
  for (const [method, path] of allowed) assert.equal(stageAllowedRoute(method, path), true, method + ' ' + path);

  const denied: [string, string][] = [
    ['GET', '/api/meetings'],
    ['POST', '/api/meetings/' + id + '/commands'],
    ['GET', '/api/stage/pairing'],
    ['POST', '/api/stage/pairing'],
    ['DELETE', '/api/stage/pairing'],
    ['PUT', '/api/settings/preferences'],
    ['GET', '/api/settings/captions'],
    ['PUT', '/api/settings/captions'],
    ['POST', '/api/assets'],
    ['POST', '/api/assets/' + id + '/delete'],
    ['GET', '/api/archive/meetings'],
    ['POST', '/api/meetings/' + id + '/recording/other'],
    ['DELETE', '/api/meetings/' + id + '/recording'],
    ['PUT', '/api/meetings/' + id + '/interaction/entry'],
    ['POST', '/api/meetings/' + id + '/interaction/entry'],
    ['PATCH', '/api/meetings/' + id + '/interaction/learner'],
    ['PATCH', '/api/meetings/' + id + '/interaction/pdf-page'],
    ['PUT', '/api/meetings/' + id + '/interaction/director'],
    ['POST', '/api/meetings/' + id + '/interaction/classwork/publication'],
    ['GET', '/api/meetings/' + id + '/minutes'],
    ['PATCH', '/api/meetings/' + id + '/minutes'],
    ['GET', '/api/students'],
    ['POST', '/api/backup/export'],
    ['POST', '/api/auth/password'],
  ];
  for (const [method, path] of denied) assert.equal(stageAllowedRoute(method, path), false, method + ' ' + path);
});

test('配对码尝试限流：窗口内失败次数用完后暂时拒绝，成功可清零', () => {
  let now = 1_000;
  const limiter = createStagePairLimiter({ maxAttempts: 3, windowMs: 10_000, now: () => now });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.check('a'), true);
    limiter.fail('a');
  }
  assert.equal(limiter.check('a'), false, '三次失败后拒绝');
  assert.equal(limiter.check('b'), true, '其他来源不受影响');
  now += 10_000;
  assert.equal(limiter.check('a'), true, '窗口过期后恢复');
  limiter.fail('a');
  limiter.clear('a');
  assert.equal(limiter.check('a'), true);
});

test('采音写接口仅讲台端可调用：录音/字幕启停、心跳、接管与分片上传全部覆盖，读接口不受限', () => {
  const id = '0d7e4a52-1f4e-4d24-9a4e-6d1a2b3c4d5e';
  const writes: [string, string][] = [
    ['POST', '/api/meetings/' + id + '/recording/start'],
    ['POST', '/api/meetings/' + id + '/recording/heartbeat'],
    ['POST', '/api/meetings/' + id + '/recording/takeover'],
    ['POST', '/api/meetings/' + id + '/recording/stop'],
    ['PUT', '/api/meetings/' + id + '/recording/chunks/12'],
    ['POST', '/api/meetings/' + id + '/captions/start'],
    ['POST', '/api/meetings/' + id + '/captions/stop'],
    ['POST', '/api/meetings/' + id + '/captions/takeover'],
    ['PUT', '/api/meetings/' + id + '/captions/frames/3'],
  ];
  for (const [method, path] of writes) assert.equal(stageCaptureRoute(method, path), true, method + ' ' + path);
  assert.equal(stageCaptureRoute('GET', '/api/meetings/' + id + '/recording'), false, '读状态仍可供管理员只读');
  assert.equal(stageCaptureRoute('GET', '/api/meetings/' + id + '/captions'), false);
  assert.equal(stageCaptureRoute('POST', '/api/meetings/' + id + '/commands'), false);
  assert.equal(stageCaptureRoute('POST', '/api/stage/capture-token'), false);
});

test('讲台采音令牌：签发可校验、过期失效、容量上限淘汰最旧', () => {
  let time = 1_000;
  const tokens = createStageCaptureTokens({ ttlMs: 100, now: () => time });
  const first = tokens.issue();
  assert.match(first, /^[a-f0-9]{48}$/);
  assert.equal(tokens.verify(first), true);
  assert.equal(tokens.verify('nope'), false);
  assert.equal(tokens.verify(undefined), false);
  time += 101;
  assert.equal(tokens.verify(first), false, '过期令牌失效');
  for (let index = 0; index < 70; index += 1) tokens.issue();
  assert.equal(tokens.issue().length, 48, '超出容量时仍可签发');
});
