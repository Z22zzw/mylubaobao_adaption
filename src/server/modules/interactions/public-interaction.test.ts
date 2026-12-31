import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';
import { createLanInteraction } from './lan-interaction.ts';
import { createPublicInteraction } from './public-interaction.ts';

const origin = 'https://qa.example.test';
const address = '127.0.0.1';

async function unusedPort() {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, address, resolve); });
  const bound = socket.address();
  assert.ok(bound && typeof bound !== 'string');
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return bound.port;
}

test('public participant shares question storage while keeping identity, routes and lifecycle separate', async t => {
  const port = await unusedPort();
  const db = new DatabaseSync(':memory:');
  const meetings = createMeetingStore(db, () => false);
  let meeting = meetings.getCurrent();
  const store = createInteractionStore(db);
  const lan = createLanInteraction(store, () => [{ name: 'test', address, netmask: '255.255.255.255' }]);
  let now = 0;
  const publicAccess = createPublicInteraction(store, { origin, port }, () => now);
  t.after(async () => { await Promise.all([publicAccess.shutdown(), lan.shutdown()]); db.close(); });
  const change = (action: 'start' | 'pause' | 'resume' | 'end' | 'exit') => {
    meeting = meetings.applyCommand(meeting.id, { action, requestId: randomUUID(), expectedRevision: meeting.revision });
  };
  function call(path: string, { token, body, host = 'qa.example.test', headerOrigin = origin, forwarded = {} }: {
    token?: string; body?: object; host?: string; headerOrigin?: string | null; forwarded?: Record<string, string>;
  } = {}) {
    return new Promise<{ status: number; value: unknown; cache: string | undefined }>((resolve, reject) => {
      const req = request({ host: address, port, path, method: body ? 'POST' : 'GET', headers: {
        Host: host, ...(headerOrigin ? { Origin: headerOrigin } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...forwarded,
      } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, value: res.headers['content-type']?.includes('application/json') ? JSON.parse(data) : data,
            cache: res.headers['cache-control'] });
        });
      });
      req.on('error', reject);
      req.setTimeout(2_000, () => req.destroy(new Error('Loopback participant request timed out')));
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  const api = '/api/participant/';
  // 会议开始前即可开启入口（配置阶段展示互动码），不再要求先开始会议。
  const draftEntry = await publicAccess.start(meeting.id);
  assert.equal(new URL(draftEntry.url).pathname, '/p');
  assert.match(new URL(draftEntry.url).hash.slice(1), /^[A-Za-z0-9_-]{24}$/);
  publicAccess.stop(meeting.id);
  change('start');
  const meetingId = meeting.id;
  const lanEntry = await lan.start(meetingId, address);
  const publicEntry = await publicAccess.start(meetingId);
  assert.deepEqual(await publicAccess.start(meetingId), publicEntry);
  assert.deepEqual(publicAccess.snapshot(meetingId), { entry: publicEntry, origin });
  const invite = new URL(publicEntry.url).hash.slice(1);
  assert.match(invite, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(new URL(publicEntry.url).origin, origin);
  assert.equal(new URL(publicEntry.url).pathname, '/p');
  const lanUrl = new URL(lanEntry.url);
  const join = (joinCode = invite) => call(api + 'join', { body: { invite: joinCode } });
  const page = await call('/p', { headerOrigin: null });
  assert.equal(page.status, 200);
  assert.equal((await call('/', { headerOrigin: null })).status, 200);
  assert.match(String(page.value), /data-participant-scope="public"/);
  assert.equal((await call('/', { headerOrigin: null, forwarded: { 'x-forwarded-for': '198.51.100.10' } })).status, 200);
  assert.equal((await call(api + 'join', { body: { invite }, headerOrigin: null })).status, 403);
  assert.equal((await call(api + 'join', { body: { invite }, headerOrigin: 'http://qa.example.test' })).status, 403);
  assert.equal((await call('/', { host: 'wrong.example.test', forwarded: { 'x-forwarded-host': 'qa.example.test' } })).status, 403);
  assert.equal((await join(lanUrl.hash.slice(1))).status, 410);

  const anonymous = await join();
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.cache, 'no-store');
  const first = (anonymous.value as { token: string }).token;
  const second = ((await join()).value as { token: string }).token;
  assert.notEqual(first, second);
  const lanJoin = await fetch(lanUrl.origin + api + 'join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invite: lanUrl.hash.slice(1) }),
  });
  assert.equal(lanJoin.status, 200);
  const lanToken = (await lanJoin.json() as { token: string }).token;
  assert.equal((await call(api + 'state', { token: lanToken })).status, 401);
  assert.equal((await fetch(lanUrl.origin + api + 'state', { headers: { Authorization: `Bearer ${first}` } })).status, 401);
  for (const path of ['captions', 'minutes', 'transcript', 'frequent-questions', 'student-profile', 'learner', 'classwork', 'course/x', 'background/x']) {
    assert.equal((await call(api + path, { token: first })).status, 404, path);
  }
  for (const path of ['/api/settings/preferences', '/api/meetings/current', '/api/conversations', '/api/skills']) {
    assert.equal((await call(path, { token: first })).status, 404, path);
  }
  assert.equal((await call(api + 'danmaku', { token: first, body: { clientMessageId: randomUUID(), text: '阻止弹幕' } })).status, 404);

  const body = { clientMessageId: randomUUID(), text: '测试匿名提问：为什么要这样？' };
  const accepted = await call(api + 'questions', { token: first, body });
  assert.equal(accepted.status, 200);
  assert.deepEqual((await call(api + 'questions', { token: first, body })).value, accepted.value);
  assert.equal((await call(api + 'questions', { token: first, body: { ...body, text: '不同内容' } })).status, 409);
  const visible = await call(api + 'state', { token: first, headerOrigin: null });
  assert.equal(visible.status, 200);
  const acceptedValue = accepted.value as { id: string; sequence: number; text: string; createdAt: number };
  const ownMessage = {
    id: acceptedValue.id, sequence: acceptedValue.sequence, text: acceptedValue.text,
    createdAt: acceptedValue.createdAt, kind: 'question',
  };
  assert.deepEqual(visible.value, {
    meeting: store.publicMeeting(meetingId), questions: [accepted.value], myMessages: [ownMessage], profile: null, student: null,
  });
  assert.deepEqual((await call(api + 'state', { token: second })).value, {
    meeting: store.publicMeeting(meetingId), questions: [], myMessages: [], profile: null, student: null,
  });
  assert.deepEqual(store.list(meetingId).questions, [accepted.value]);

  change('pause');
  // 课间休息不接收提问：新提问与同一编号重试都返回 409 课间提示；恢复后可继续。
  const duringPause = await call(api + 'questions', { token: first, body: { ...body, clientMessageId: randomUUID() } });
  assert.equal(duringPause.status, 409);
  assert.equal((duringPause.value as { code: string }).code, 'INTERACTION_PAUSED');
  assert.equal((await call(api + 'questions', { token: first, body })).status, 409);
  change('resume');
  const resumed = await call(api + 'questions', { token: first, body: { ...body, clientMessageId: randomUUID() } });
  assert.equal(resumed.status, 200);
  const submitted = [accepted.value, resumed.value];
  for (let index = 2; index < 10; index += 1) {
    const response = await call(api + 'questions', { token: first, body: { ...body, clientMessageId: randomUUID() } });
    assert.equal(response.status, 200);
    submitted.push(response.value);
  }
  const capped = await call(api + 'questions', { token: first, body: { ...body, clientMessageId: randomUUID() } });
  assert.equal(capped.status, 429);
  assert.equal((capped.value as { code: string }).code, 'PARTICIPANT_QUESTION_RATE');
  assert.deepEqual((await call(api + 'questions', { token: first, body })).value, accepted.value);
  const another = await call(api + 'questions', { token: second, body });
  assert.equal(another.status, 200);
  submitted.push(another.value);
  now = 10_000;
  const afterCooldown = await call(api + 'questions', { token: first, body: { ...body, clientMessageId: randomUUID() } });
  assert.equal(afterCooldown.status, 200);
  submitted.push(afterCooldown.value);
  await publicAccess.stop(meetingId);
  assert.deepEqual(publicAccess.snapshot(meetingId), { entry: null, origin });
  assert.equal((await call(api + 'state', { token: first })).status, 410);
  assert.equal((await join()).status, 410);
  assert.equal((await fetch(lanUrl.origin + api + 'state', { headers: { Authorization: `Bearer ${lanToken}` } })).status, 200);
  const reopened = await publicAccess.start(meetingId);
  // 关闭再开启沿用同一邀请码与二维码版本：已扫码的手机不必重扫，老 token 继续有效。
  assert.equal(reopened.url, publicEntry.url);
  assert.equal(reopened.qrVersion, publicEntry.qrVersion);
  assert.equal((await join()).status, 200);
  assert.equal((await call(api + 'state', { token: first })).status, 200);
  const renewed = await join(new URL(reopened.url).hash.slice(1));
  assert.equal(renewed.status, 200);
  const renewedToken = (renewed.value as { token: string }).token;
  change('end');
  // 会后只读：入口保留，已加入手机仍可读取状态；写入被拦截。
  assert.equal((await call(api + 'state', { token: renewedToken })).status, 200);
  assert.equal((await call(api + 'questions', { token: renewedToken, body: { clientMessageId: randomUUID(), text: '结束后提问' } })).status, 410);
  await publicAccess.stop(meetingId);
  assert.equal(publicAccess.entry(meetingId), null);
  assert.equal((await call(api + 'state', { token: renewedToken })).status, 410);
  assert.deepEqual(store.list(meetingId).questions, submitted);
});

test('shutdown during initial listener startup rejects the invitation and closes the port', async t => {
  const port = await unusedPort();
  const db = new DatabaseSync(':memory:');
  const meetings = createMeetingStore(db, () => false);
  const draft = meetings.getCurrent();
  const meeting = meetings.applyCommand(draft.id, { action: 'start', requestId: randomUUID(), expectedRevision: draft.revision });
  const store = createInteractionStore(db);
  let closing: Promise<void> | undefined;
  const publicAccess = createPublicInteraction({
    ...store,
    publicMeeting(id) {
      const current = store.publicMeeting(id);
      if (!closing) queueMicrotask(() => { closing = publicAccess.shutdown(); });
      return current;
    },
  }, { origin, port });
  t.after(async () => { await publicAccess.shutdown(); db.close(); });

  await assert.rejects(() => publicAccess.start(meeting.id), { code: 'PUBLIC_INTERACTION_UNAVAILABLE', statusCode: 503 });
  assert.ok(closing);
  await closing;
  assert.equal(publicAccess.entry(meeting.id), null);
  await assert.rejects(() => new Promise<void>((resolve, reject) => {
    const req = request({ host: address, port, path: '/', agent: false }, response => { response.resume(); resolve(); });
    req.once('error', reject);
    req.end();
  }), { code: 'ECONNREFUSED' });
});
