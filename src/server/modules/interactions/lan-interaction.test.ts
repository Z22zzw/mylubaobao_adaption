import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import type { Asset } from '../../../contracts/assets.ts';
import type { CaptionState } from '../../../contracts/captions.ts';
import type { InteractionEntry, ParticipantMinutesVersion, ParticipantSidebarStyle } from '../../../contracts/interaction.ts';
import type { LearnerSubmission, LearnerValues } from '../../../contracts/learner.ts';
import { createClassworkSession } from '../assignments/classwork-session.ts';
import { LearnerError } from '../assignments/learner-store.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { registerInteractionRoutes } from './interaction-routes.ts';
import { createInteractionStore } from './interaction-store.ts';
import { createLanInteraction } from './lan-interaction.ts';

const address = '127.0.0.1';

function setup(t: TestContext, presentation?: Parameters<typeof createLanInteraction>[3]) {
  const db = new DatabaseSync(':memory:');
  const meetings = createMeetingStore(db, () => false);
  let current = meetings.getCurrent();
  let time = 0;
  const store = createInteractionStore(db);
  const lan = createLanInteraction(store, () => [{ name: 'test', address, netmask: '255.255.255.255' }], () => time, presentation);
  t.after(async () => {
    try {
      await lan.shutdown();
    } finally {
      db.close();
    }
  });
  return {
    lan,
    store,
    id: current.id,
    advanceTo: (now: number) => { time = now; },
    command(action: 'start' | 'pause' | 'resume' | 'end' | 'exit') {
      current = meetings.applyCommand(current.id, { action, requestId: randomUUID(), expectedRevision: current.revision });
      return current;
    },
  };
}

function participant(entry: InteractionEntry) {
  const url = new URL(entry.url);
  function send(path: string, token?: string, body?: object, method = body ? 'POST' : 'GET') {
    return fetch(url.origin + '/api/participant/' + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(2000),
    });
  }
  // 入口关闭再打开会复用同一监听地址：连接池里的死套接字可能先失败一次，
  // 真实手机会按轮询重试，测试同样重试一次，避免把瞬时网络错误当成契约失败。
  async function request(path: string, token?: string, body?: object, method = body ? 'POST' : 'GET') {
    try { return await send(path, token, body, method); }
    catch { return send(path, token, body, method); }
  }
  return {
    async join() {
      const response = await request('join', undefined, { invite: url.hash.slice(1) });
      assert.equal(response.status, 200);
      return (await response.json()).token as string;
    },
    state: (token: string) => request('state', token),
    captions: (token?: string) => request('captions', token),
    minutes: (token?: string) => request('minutes', token),
    transcript: (token?: string, query = '') => request('transcript' + query, token),
    bindStudent: (token: string, studentId: string) => request('student', token, { studentId }, 'PUT'),
    studentProfile: (token?: string) => request('student-profile', token),
    learnerProfile: (token?: string) => request('learner/profile', token),
    learnerSidebar: (token?: string) => request('learner', token),
    submitClasswork: (token: string, body: object) => request('classwork', token, body),
    listClasswork: (token?: string) => request('classwork', token),
    publishClasswork: (token: string, body: object) => request('classwork/publication', token, body),
    withdrawClasswork: (token: string, body: object) => request('classwork/publication', token, body, 'DELETE'),
    saveLearner: (token: string, body: object) => request('learner/profile', token, body, 'PUT'),
    profile: (token: string, body: object) => request('profile', token, body, 'PUT'),
    submit: (token: string, message: { clientMessageId: string; text: string; authorName?: string }) => request('questions', token, message),
  };
}

async function expectStatus(request: Promise<Response>, status: number) {
  const response = await request;
  assert.equal(response.status, status);
  return response.json();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

test('interaction entry can be opened and joined before the meeting starts (draft)', async t => {
  const { lan, id, store } = setup(t);
  // 不调用 command('start')：会议仍处于 draft，主持人应能先配置并开启互动码。
  assert.equal(store.publicMeeting(id).phase, 'draft');
  const entry = await lan.start(id, address);
  assert.equal(new URL(entry.url).pathname, '/p');
  const phone = participant(entry);
  const token = await phone.join();
  const state = await expectStatus(phone.state(token), 200);
  assert.equal(state.meeting.phase, 'draft');
});

test('online counts unique active identities and interacting counts only their successful questions', async t => {
  const { lan, id, advanceTo, command } = setup(t);
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const check = (online: number, interacting: number) => assert.deepEqual(lan.snapshot(id), {
    entry, metrics: { online, interacting, submitted: 0 }, transcriptShared: false, learnerEnabled: true, courseFollowing: false, raiseEnabled: true,
  });
  check(0, 0);
  const first = await phone.join();
  const second = await phone.join();
  await expectStatus(phone.state(first), 200);
  await expectStatus(phone.state(first), 200);
  check(2, 0);

  advanceTo(20_000);
  const message = { clientMessageId: randomUUID(), text: '这个实况问题怎么解决？' };
  await expectStatus(phone.submit(first, message), 200);
  check(2, 1);
  command('pause');
  advanceTo(29_999);
  check(2, 1);
  advanceTo(30_000);
  check(1, 1);

  const paused = await expectStatus(phone.state(second), 200);
  assert.equal(paused.meeting.phase, 'paused');
  check(2, 1);
  advanceTo(49_999);
  check(2, 1);
  advanceTo(50_000);
  check(1, 0);
  // 课间休息不接收提问：提交返回 409 课间提示，也不会刷新在场或互动计数。
  const pausedSubmit = await phone.submit(first, message);
  assert.equal(pausedSubmit.status, 409);
  assert.equal((await pausedSubmit.json()).code, 'INTERACTION_PAUSED');
  check(1, 0);

  advanceTo(60_000);
  check(0, 0);
  await expectStatus(phone.state(first), 200);
  check(1, 1);
  // 恢复上课后照常受理。
  command('resume');
  await expectStatus(phone.submit(first, { clientMessageId: randomUUID(), text: '恢复后还能继续提问吗？' }), 200);
});

test('empty snapshots follow entry closure and meeting lifetime without reusing identities', async t => {
  const { lan, id, command } = setup(t);
  const closed = { entry: null, metrics: null, raiseEnabled: true };
  assert.deepEqual(lan.snapshot(id), closed);
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const oldToken = await phone.join();
  await expectStatus(phone.submit(oldToken, { clientMessageId: randomUUID(), text: '旧入口提问' }), 200);
  assert.deepEqual(lan.snapshot(id), {
    entry, metrics: { online: 1, interacting: 1, submitted: 0 }, transcriptShared: false, learnerEnabled: true, courseFollowing: false, raiseEnabled: true,
  });
  assert.deepEqual(lan.snapshot(randomUUID()), closed);

  await lan.stop(id);
  assert.deepEqual(lan.snapshot(id), closed);
  const reopened = await lan.start(id, address);
  // 重开沿用同一入口，已加入的手机仍算在场，不需要重新扫码。
  assert.deepEqual(lan.snapshot(id), {
    entry: reopened, metrics: { online: 1, interacting: 0, submitted: 0 }, transcriptShared: false, learnerEnabled: true, courseFollowing: false, raiseEnabled: true,
  });
  await expectStatus(participant(reopened).state(oldToken), 200);
  await participant(reopened).join();
  assert.deepEqual(lan.snapshot(id), {
    entry: reopened, metrics: { online: 2, interacting: 0, submitted: 0 }, transcriptShared: false, learnerEnabled: true, courseFollowing: false, raiseEnabled: true,
  });

  command('end');
  assert.deepEqual(lan.snapshot(id), closed);
  const next = command('exit');
  assert.deepEqual(lan.snapshot(next.id), closed);
});

test('participant captions are absent by default even with a valid joining token', async t => {
  const { lan, id, command } = setup(t);
  command('start');
  const phone = participant(await lan.start(id, address));
  const token = await phone.join();
  assert.equal(Object.hasOwn(await expectStatus(phone.state(token), 200), 'captionsEnabled'), false);
  assert.equal((await expectStatus(phone.captions(), 401)).code, 'INTERACTION_UNAUTHORIZED');
  assert.equal((await expectStatus(phone.captions(token), 404)).code, 'CAPTIONS_UNAVAILABLE');
});

test('participant captions expose interim and final text with live permission, phase and entry checks', async t => {
  const partial = { id: 'private-partial', startMs: 300, endMs: 400, text: '本场临时字幕' };
  const final = { id: 'private-final', startMs: 100, endMs: 300, text: '本场定稿字幕' };
  let enabled = false;
  let reads = 0;
  let snapshot: CaptionState = {
    meetingId: 'private-meeting', status: 'active', owned: true, sessionId: 'private-session',
    partial, final, revision: 7, error: 'private-error', serverTime: 100,
  };
  const { lan, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null,
      studentProfileSidebar: null,
      captionsEnabled: enabled,
    }),
    readCaptions: meetingId => {
      reads++;
      return meetingId === id ? snapshot : { ...snapshot, revision: 8, partial: null, final: null };
    },
  });
  command('start');
  const phone = participant(await lan.start(id, address));
  const token = await phone.join();

  assert.equal(Object.hasOwn(await expectStatus(phone.state(token), 200), 'captionsEnabled'), false);
  await expectStatus(phone.captions(token), 404);
  enabled = true;
  const state = await expectStatus(phone.state(token), 200);
  assert.equal(state.captionsEnabled, true);
  assert.equal(Object.hasOwn(state, 'captions'), false);
  await expectStatus(phone.captions('z'.repeat(32)), 401);
  assert.equal(reads, 0);

  const initial = await phone.captions(token);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await initial.json(),
    { revision: 7, partial: partial.text, final: final.text });
  snapshot = { ...snapshot, partial: { ...partial, startMs: 200 } };
  assert.deepEqual(await expectStatus(phone.captions(token), 200),
    { revision: 7, partial: partial.text, final: final.text });
  snapshot = { ...snapshot, status: 'stopped', partial };
  assert.deepEqual(await expectStatus(phone.captions(token), 200),
    { revision: 7, partial: partial.text, final: final.text });
  snapshot = { ...snapshot, status: 'finishing' };
  assert.deepEqual(await expectStatus(phone.captions(token), 200),
    { revision: 7, partial: partial.text, final: final.text });

  command('pause');
  assert.deepEqual(await expectStatus(phone.captions(token), 200),
    { revision: 7, partial: partial.text, final: final.text });
  enabled = false;
  assert.equal(Object.hasOwn(await expectStatus(phone.state(token), 200), 'captionsEnabled'), false);
  await expectStatus(phone.captions(token), 404);
  assert.equal(reads, 5);
  enabled = true;
  command('end');
  await expectStatus(phone.captions(token), 410);
  assert.equal(reads, 5);

  const next = command('exit');
  command('start');
  const replacement = participant(await lan.start(next.id, address));
  await expectStatus(replacement.captions(token), 401);
  assert.deepEqual(await expectStatus(replacement.captions(await replacement.join()), 200),
    { revision: 8, partial: null, final: null });
});

test('mobile minutes are always readable without a share switch, private fields filtered, and stay read-only after end', async t => {
  let style: ParticipantSidebarStyle | null = null;
  let version: (ParticipantMinutesVersion & { providerId: string; coverage: string; evidence: { quote: string }[] }) | null = null;
  let reads = 0;
  const { lan, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null, minutesSidebar: style,
    }),
    readMinutes: meetingId => {
      assert.equal(meetingId, id);
      reads++;
      return version;
    },
  });

  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const state = () => expectStatus(phone.state(token), 200);

  // 纪要在无分享开关的情况下始终可读；侧栏样式缺省时回落到默认 icons。
  style = 'cards';
  assert.deepEqual((await state()).minutesSidebar, { style: 'cards', revision: null });
  await expectStatus(phone.minutes(), 401);
  await expectStatus(phone.minutes('z'.repeat(32)), 401);
  assert.equal(reads, 1);
  style = null;
  assert.deepEqual((await state()).minutesSidebar, { style: 'icons', revision: null });
  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: null });
  style = 'cards';

  const first = { text: '纪要成功正文', updatedAt: 5_000, revision: 1 };
  const privateFields = { providerId: 'private-provider', coverage: 'private-coverage', evidence: [{ quote: 'private-subtitle' }] };
  version = { ...first, ...privateFields };
  const publicState = await state();
  assert.deepEqual(publicState.minutesSidebar, { style: 'cards', revision: 1 });
  assert.doesNotMatch(JSON.stringify(publicState), /纪要成功正文|private|updatedAt/);
  const visible = await phone.minutes(token);
  assert.equal(visible.status, 200);
  assert.equal(visible.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await visible.json(), { version: first });

  command('pause');
  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: first });
  const second = { text: '新成功纪要', updatedAt: 7_000, revision: 2 };
  version = { ...second, ...privateFields };
  assert.deepEqual((await state()).minutesSidebar, { style: 'cards', revision: 2 });
  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: second });

  // 成文总结与会中阶段纪要随公开 version 下发（与大屏同源），私有字段仍被过滤。
  const summary = { overview: '成文概述。', sections: [{ id: 'decision' as const, paragraphs: ['已达成决议。'] }], generatedAt: 9_000 };
  const phases = [{
    sequence: 1, startMs: 0, endMs: 60_000, title: '定积分的概念', conclusion: '用分割与求和求面积。',
    points: [{ at: '00:10', text: '黎曼和' }],
  }];
  version = { ...second, summary, phases, ...privateFields };
  const withPhases = await expectStatus(phone.minutes(token), 200);
  assert.deepEqual(withPhases.version, { ...second, summary, phases });
  assert.deepEqual(withPhases.version.phases, phases, '阶段纪要必须原样下发手机端');
  assert.doesNotMatch(JSON.stringify(withPhases), /private-provider|private-coverage|private-subtitle/);

  // 会议结束后入口保留只读：纪要/总结/阶段仍可读，但写入被拒。
  command('end');
  const endedState = await expectStatus(phone.state(token), 200);
  assert.equal(endedState.meeting.phase, 'ended');
  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: { ...second, summary, phases } });
  assert.equal((await phone.submit(token, { clientMessageId: randomUUID(), text: '结束后提问' })).status, 410);
  // 未加入的手机仍不能读取。
  await expectStatus(phone.minutes(), 401);
});

test('mobile state collects my own questions and reflections in myMessages, classified like the wall and readable after end', async t => {
  const { lan, id, command } = setup(t);
  command('start');
  const entry = await lan.start(id, address);
  const first = participant(entry);
  const token = await first.join();
  const question = await first.submit(token, { clientMessageId: randomUUID(), text: '定积分的定义里为什么要分割成小矩形？' });
  assert.equal(question.status, 200);
  const reflection = await first.submit(token, { clientMessageId: randomUUID(), text: '今天学到了很多，讲得很棒。' });
  assert.equal(reflection.status, 200);
  const state = await expectStatus(first.state(token), 200);
  assert.deepEqual(state.myMessages.map((message: { text: string; kind: string }) => ({ text: message.text, kind: message.kind })), [
    { text: '定积分的定义里为什么要分割成小矩形？', kind: 'question' },
    { text: '今天学到了很多，讲得很棒。', kind: 'reflection' },
  ]);
  assert.ok(state.myMessages.every((message: { id: string; sequence: number; createdAt: number }) =>
    typeof message.id === 'string' && typeof message.sequence === 'number' && Number.isFinite(message.createdAt)));
  assert.doesNotMatch(JSON.stringify(state), /participantId/, '不得泄露内部 participantId');

  // 其他手机看不到我的收纳。
  const other = participant(entry);
  const otherToken = await other.join();
  const otherState = await expectStatus(other.state(otherToken), 200);
  assert.deepEqual(otherState.myMessages, []);

  // 会后仍可查看我的发言收纳。
  command('end');
  const ended = await expectStatus(first.state(token), 200);
  assert.equal(ended.meeting.phase, 'ended');
  assert.deepEqual(ended.myMessages.map((message: { kind: string }) => message.kind), ['question', 'reflection']);
});

test('mobile transcript independently shares bounded finalized pages during the current entry', async t => {
  let style: ParticipantSidebarStyle | null = 'text';
  const finalized = Array.from({ length: 53 }, (_, i) => ({
    id: 'private-segment-' + i, startMs: i * 1_200, endMs: i * 1_200 + 480, text: '定稿 ' + (i + 1),
  }));
  const pageReads: Array<[number, number]> = [];
  const minutes = { text: '独立纪要', updatedAt: 3_000, revision: 1 };
  const { lan, store, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null, minutesSidebar: 'cards', transcriptSidebar: style,
    }),
    readMinutes: () => minutes,
    readTranscript: (meetingId: string, after: number, limit: number) => {
      assert.equal(meetingId, id);
      pageReads.push([after, limit]);
      return { incomplete: true, segments: finalized.filter(segment => segment.startMs >= after).slice(0, limit) };
    },
  });
  const admin = Fastify();
  t.after(() => admin.close());
  registerInteractionRoutes(admin, store, lan);
  const path = '/api/meetings/' + id + '/interaction';
  async function share(kind: 'transcript', body: object, status = 200) {
    const response = await admin.inject({ method: 'PATCH', url: path + '/' + kind + '-share', payload: body });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  function published(segments: typeof finalized) {
    return segments.map(({ startMs, endMs, text }) => ({ startMs, endMs, text }));
  }

  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const patch = { entryVersion: entry.qrVersion, enabled: true };
  const state = () => expectStatus(phone.state(token), 200);
  assert.equal(lan.snapshot(id).transcriptShared, false);
  assert.equal(Object.hasOwn(await state(), 'transcriptSidebar'), false);
  assert.equal((await expectStatus(phone.transcript(token, '?after=-1'), 404)).code, 'TRANSCRIPT_UNAVAILABLE');
  await expectStatus(phone.transcript(undefined), 401);
  assert.deepEqual(pageReads, []);
  const publicPatch = await fetch(new URL(path + '/transcript-share', entry.url), {
    method: 'PATCH', body: JSON.stringify(patch),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2_000),
  });
  assert.equal(publicPatch.status, 404);
  await share('transcript', { ...patch, enabled: 'yes' }, 400);
  await share('transcript', { ...patch, extra: true }, 400);
  await share('transcript', { enabled: true }, 400);
  assert.equal((await share('transcript', { ...patch, entryVersion: randomUUID() }, 409)).code, 'INTERACTION_ENTRY_CHANGED');

  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: minutes });
  const enabled = await share('transcript', patch);
  assert.equal(enabled.transcriptShared, true);
  const visibleState = await state();
  assert.equal(visibleState.transcriptSidebar, 'text');
  assert.doesNotMatch(JSON.stringify(visibleState), /定稿|private-segment/);
  for (const invalid of ['?after=-1', '?after=1.5', '?after=9007199254740992', '?after=0&after=1']) {
    assert.equal((await expectStatus(phone.transcript(token, invalid), 400)).code, 'INVALID_SEQUENCE');
  }
  assert.deepEqual(pageReads, []);

  const cursor = finalized[49].endMs;
  const first = await phone.transcript(token);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await first.json(), { segments: published(finalized.slice(0, 50)), nextAfterMs: cursor, incomplete: true });
  assert.deepEqual(await expectStatus(phone.transcript(token, '?after=' + cursor), 200), {
    segments: published(finalized.slice(50)), nextAfterMs: null, incomplete: true,
  });
  assert.deepEqual(pageReads, [[0, 51], [cursor, 51]]);
  assert.deepEqual(await expectStatus(phone.transcript(token, '?after=' + Number.MAX_SAFE_INTEGER), 200), {
    segments: [], nextAfterMs: null, incomplete: true,
  });

  command('pause');
  await expectStatus(phone.transcript(token), 200);
  style = null;
  assert.equal(Object.hasOwn(await state(), 'transcriptSidebar'), false);
  await expectStatus(phone.transcript(token), 404);
  style = 'icons';
  assert.equal((await state()).transcriptSidebar, 'icons');
  await share('transcript', { ...patch, enabled: false });
  await expectStatus(phone.transcript(token), 404);
  assert.deepEqual(await expectStatus(phone.minutes(token), 200), { version: minutes });
  await share('transcript', patch);
  assert.deepEqual(await lan.start(id, address), entry);
  assert.equal(lan.snapshot(id).transcriptShared, true);

  await lan.stop(id);
  assert.equal((await share('transcript', patch, 410)).code, 'INTERACTION_CLOSED');
  const replacement = await lan.start(id, address);
  // 关掉再打开：邀请码与二维码版本都沿用，老配置版本与老手机 token 同时有效。
  assert.deepEqual(replacement, entry);
  assert.equal(lan.snapshot(id).transcriptShared, false);
  const next = participant(replacement);
  await expectStatus(next.transcript(token), 404);
  const nextToken = await next.join();
  await expectStatus(next.transcript(nextToken), 404);
  await share('transcript', { ...patch, entryVersion: replacement.qrVersion });
  await expectStatus(next.transcript(nextToken), 200);
  // 关闭期间没有重新扫码的老手机，恢复后直接回到同一身份。
  await expectStatus(next.transcript(token), 200);
  // 纪要默认共享：即便只开了实录，纪要仍可用。
  assert.deepEqual(await expectStatus(next.minutes(nextToken), 200), { version: minutes });
  command('end');
  await expectStatus(next.transcript(nextToken), 410);
});

test('the phone learner form and read-only view require this entry switch and the bound student, not sidebar menu styles', async t => {
  const studentOne = randomUUID();
  const studentTwo = randomUUID();
  const values: LearnerValues = { learned: '第一位的所学', acquired: '课堂收获', reflection: '保持换行\n下一段' };
  const records = new Map<string, LearnerSubmission>();
  const saveStudents: string[] = [];
  const readStudents: string[] = [];
  let profileStyle: ParticipantSidebarStyle | null = 'cards';
  let learnerStyle: ParticipantSidebarStyle | null = null;
  const { lan, store, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: profileStyle, learnerSidebar: learnerStyle,
    }),
    classwork: meetingId => createClassworkSession({ meetingId, assignments: {
      hasStudent: studentId => studentId === studentOne || studentId === studentTwo,
      listParticipant: () => { throw new Error('unexpected list'); },
      createParticipant: () => { throw new Error('unexpected assignment'); },
    } }),
    studentRoster: () => [
      { id: studentOne, name: '第一位', className: '一班', avatar: 'student-1' as const },
      { id: studentTwo, name: '第二位', className: '一班', avatar: 'student-2' as const },
    ],
    readStudentProfile: studentId => ({
      name: studentId === studentOne ? '第一位' : '第二位', className: '一班',
      avatar: studentId === studentOne ? 'student-1' as const : 'student-2' as const,
    }),
    learner: {
      read(meetingId: string, studentId: string) {
        assert.equal(meetingId, id);
        readStudents.push(studentId);
        return records.get(studentId) ?? null;
      },
      save(meetingId: string, studentId: string, raw: unknown) {
        assert.equal(meetingId, id);
        const input = raw as { expectedRevision: number | null; values: LearnerValues };
        if (input.expectedRevision !== null) throw new LearnerError(409, 'LEARNER_REVISION_CONFLICT', '学习生记录已更新。');
        saveStudents.push(studentId);
        const submission = {
          values: input.values, revision: 1, updatedAt: 5000, privateStudentId: studentId,
        };
        records.set(studentId, submission);
        return submission;
      },
    },
  });
  const admin = Fastify();
  t.after(() => admin.close());
  registerInteractionRoutes(admin, store, lan);
  const path = '/api/meetings/' + id + '/interaction/learner';
  async function toggle(body: object, status = 200) {
    const response = await admin.inject({ method: 'PATCH', url: path, payload: body });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }

  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const otherToken = await phone.join();
  const unbound = await phone.join();
  const patch = { entryVersion: entry.qrVersion, enabled: true };
  const save = { requestId: randomUUID(), expectedRevision: null, values };
  const expected = { values, revision: 1, updatedAt: 5000 };
  // 学习生默认开启；本用例要验证手动 gating，先显式关闭回到初始前提。
  await toggle({ entryVersion: entry.qrVersion, enabled: false });
  assert.equal(lan.snapshot(id).learnerEnabled, false);
  assert.equal((await expectStatus(phone.learnerProfile(token), 404)).code, 'LEARNER_UNAVAILABLE');
  await expectStatus(phone.learnerSidebar(undefined), 401);
  assert.deepEqual(readStudents, []);
  await toggle({ ...patch, enabled: 'true' }, 400);
  await toggle({ ...patch, extra: 1 }, 400);
  assert.equal((await toggle({ ...patch, entryVersion: randomUUID() }, 409)).code, 'INTERACTION_ENTRY_CHANGED');
  const forged = await fetch(new URL(path, entry.url), {
    method: 'PATCH', body: JSON.stringify(patch),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2_000),
  });
  assert.equal(forged.status, 404);

  const classwork = lan.classwork(id, entry.qrVersion);
  classwork.setEnabled(true);
  await expectStatus(phone.bindStudent(token, studentOne), 200);
  await expectStatus(phone.bindStudent(otherToken, studentTwo), 200);
  classwork.setEnabled(false);
  const enabled = await toggle(patch);
  assert.equal(enabled.learnerEnabled, true);
  assert.equal(enabled.transcriptShared, false);
  assert.equal((await expectStatus(phone.learnerProfile(unbound), 403)).code, 'LEARNER_UNBOUND');
  assert.equal((await expectStatus(phone.saveLearner(unbound, save), 403)).code, 'LEARNER_UNBOUND');
  assert.equal((await expectStatus(phone.state(unbound), 200)).learnerProfile, undefined);
  assert.deepEqual(await expectStatus(phone.learnerProfile(token), 200), { record: null, canEdit: true });
  assert.deepEqual(await expectStatus(phone.saveLearner(token, save), 200), expected);
  assert.equal((await expectStatus(phone.saveLearner(token, { ...save, expectedRevision: 9 }), 409)).code, 'LEARNER_REVISION_CONFLICT');
  assert.deepEqual(saveStudents, [studentOne]);
  const state = await expectStatus(phone.state(token), 200);
  assert.equal(state.learnerProfile, true);
  assert.equal(state.learnerSidebar, undefined);
  assert.equal(state.classwork, null);
  assert.doesNotMatch(JSON.stringify(state), /第一位的所学/);
  // 放映方案侧栏样式不再作为门槛：未勾选 learner 样式时只读接口依然按后台开关开放。
  assert.deepEqual(await expectStatus(phone.learnerSidebar(token), 200), { record: expected });

  learnerStyle = 'text';
  assert.equal((await expectStatus(phone.state(token), 200)).learnerSidebar, 'text');
  assert.equal((await expectStatus(phone.learnerSidebar(unbound), 403)).code, 'LEARNER_UNBOUND');
  const publicRecord = await phone.learnerSidebar(token);
  assert.equal(publicRecord.status, 200);
  assert.equal(publicRecord.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await publicRecord.json(), { record: expected });
  assert.deepEqual(await expectStatus(phone.learnerSidebar(otherToken), 200), { record: null });
  // 我的档案侧栏样式也不再作为门槛：取消勾选 student-profile 后仍可读姓名班级、填写并读取学习生。
  profileStyle = null;
  assert.deepEqual(await expectStatus(phone.studentProfile(token), 200), { name: '第一位', className: '一班', avatar: 'student-1' });
  await expectStatus(phone.learnerProfile(token), 200);
  assert.equal((await expectStatus(phone.state(token), 200)).learnerProfile, true);
  assert.deepEqual(await expectStatus(phone.learnerSidebar(token), 200), { record: expected });
  profileStyle = 'icons';
  command('pause');
  // 课间休息只读：学习生仍可读取，但不可编辑保存，草稿由手机端保留到恢复上课。
  assert.deepEqual(await expectStatus(phone.learnerProfile(token), 200), { record: expected, canEdit: false });
  assert.deepEqual(await expectStatus(phone.learnerSidebar(token), 200), { record: expected });
  const pausedSave = { requestId: randomUUID(), expectedRevision: null, values };
  assert.equal((await expectStatus(phone.saveLearner(token, pausedSave), 409)).code, 'INTERACTION_PAUSED');
  assert.deepEqual(saveStudents, [studentOne]);
  command('resume');
  assert.deepEqual(await expectStatus(phone.learnerProfile(token), 200), { record: expected, canEdit: true });
  assert.deepEqual(await expectStatus(phone.saveLearner(token, pausedSave), 200), expected);
  assert.deepEqual(saveStudents, [studentOne, studentOne]);
  assert.equal((await toggle({ ...patch, enabled: false })).learnerEnabled, false);
  await expectStatus(phone.learnerProfile(token), 404);
  await expectStatus(phone.learnerSidebar(token), 404);
  const hidden = await expectStatus(phone.state(token), 200);
  assert.equal(hidden.learnerProfile, undefined);
  assert.equal(hidden.learnerSidebar, undefined);
  assert.equal(hidden.studentProfileSidebar, 'icons');

  await lan.stop(id);
  const newEntry = await lan.start(id, address);
  // 重开复用同一入口与二维码版本：手机不需要重新扫码，绑定身份也不会被清掉。
  assert.deepEqual(newEntry, entry);
  const next = participant(newEntry);
  await toggle({ entryVersion: newEntry.qrVersion, enabled: false });
  assert.equal(lan.snapshot(id).learnerEnabled, false);
  assert.equal((await expectStatus(next.learnerProfile(token), 404)).code, 'LEARNER_UNAVAILABLE');
  await toggle({ ...patch, entryVersion: newEntry.qrVersion });
  // 老 token 不只没失效，名单绑定也随身份补回：重开入口后直接读回原来的学习生记录。
  const resumed = await expectStatus(next.learnerProfile(token), 200);
  assert.equal(resumed.record?.values.learned, '第一位的所学');
  const nextToken = await next.join();
  assert.equal((await expectStatus(next.learnerProfile(nextToken), 403)).code, 'LEARNER_UNBOUND');
  command('end');
  await expectStatus(next.learnerSidebar(nextToken), 410);
});

test('learner form works when the host enables the switch even with every sidebar menu style empty', async t => {
  // 复现现场问题：主持人后台已开启学习生，但放映方案手机侧栏菜单未勾选任何样式。
  // 学习生入口必须只由后台开关 + 已绑定学生决定，学/习/生可填写、可提交、可回读。
  const studentId = randomUUID();
  const records = new Map<string, LearnerSubmission>();
  const values: LearnerValues = { learned: '学到了安排时间', acquired: '习得了协作', reflection: '生｜还想多练习' };
  const { lan, id, command } = setup(t, {
    // 关键前提：三个侧栏样式全为 null（手机侧栏没有勾选学习生/学生档案）。
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null, learnerSidebar: null,
    }),
    classwork: meetingId => createClassworkSession({ meetingId, assignments: {
      hasStudent: value => value === studentId,
      listParticipant: () => { throw new Error('unexpected list'); },
      createParticipant: () => { throw new Error('unexpected assignment'); },
    } }),
    studentRoster: () => [{ id: studentId, name: '学习生甲', className: '一班', avatar: 'student-1' as const }],
    readStudentProfile: () => ({ name: '学习生甲', className: '一班', avatar: 'student-1' as const }),
    learner: {
      read(_meetingId: string, bound: string) { return records.get(bound) ?? null; },
      save(meetingId: string, bound: string, raw: unknown) {
        const input = raw as { expectedRevision: number | null; values: LearnerValues };
        const submission = {
          values: input.values, revision: 1, updatedAt: 7000, privateStudentId: bound,
        };
        assert.equal(meetingId, id);
        records.set(bound, submission);
        return submission;
      },
    },
  });
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();

  // 未绑定：明确引导，不是「未开放」。
  assert.equal((await expectStatus(phone.learnerProfile(token), 403)).code, 'LEARNER_UNBOUND');

  // 绑定学生后，即便侧栏样式全空，state 仍下发可填写标记，接口可用。
  await expectStatus(phone.bindStudent(token, studentId), 200);
  const state = await expectStatus(phone.state(token), 200);
  assert.equal(state.learnerProfile, true);
  assert.deepEqual(await expectStatus(phone.learnerProfile(token), 200), { record: null, canEdit: true });

  // 学/习/生三项真实提交，服务端按会议+学生落库，并可回读为档案库详情数据源。
  const saved = await expectStatus(phone.saveLearner(token, {
    requestId: randomUUID(), expectedRevision: null, values,
  }), 200);
  assert.deepEqual(saved.values, values);
  assert.deepEqual(await expectStatus(phone.learnerProfile(token), 200), { record: saved, canEdit: true });
  assert.deepEqual(records.get(studentId)?.values, values);
});

test('phones read only the host PDF page and cancel stale or disconnected renders', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-course-render-test-'));
  const path = join(dir, 'fixture.pdf');
  const original = Buffer.from('%PDF-1.4 test original');
  const png = Buffer.from('synthetic renderer output');
  await writeFile(path, original);
  t.after(() => rm(dir, { force: true, recursive: true }));
  const source: Asset = {
    id: randomUUID(), name: 'fixture.pdf', purpose: 'course', kind: 'pdf', mime: 'application/pdf',
    size: original.length, checksum: 'private', available: true, createdAt: 'private',
  };
  const handles: FileHandle[] = [];
  const closes: Promise<void>[] = [];
  const pages: number[] = [];
  let onRender: ((signal: AbortSignal) => void) | undefined;
  let complete: ((page: number, signal: AbortSignal) => { png: Buffer; pageCount: number } | Promise<{ png: Buffer; pageCount: number }>) | undefined;
  const { lan, store, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null, displayCourseId: source.id,
    }),
    backgroundAssets: {
      getMetadata: assetId => assetId === source.id ? source : undefined,
      async openContent(assetId) {
        assert.equal(assetId, source.id);
        const file = await open(path);
        handles.push(file);
        const closed = deferred<void>();
        const closeFile = file.close.bind(file);
        file.close = async () => {
          await closeFile();
          closed.resolve();
        };
        closes.push(closed.promise);
        return { file, asset: source };
      },
    },
    async renderPdfPage(file, page, signal) {
      pages.push(page);
      assert.equal(file, handles.at(-1));
      if (complete) return complete(page, signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        onRender?.(signal);
      });
    },
  });
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const admin = Fastify();
  t.after(() => admin.close());
  registerInteractionRoutes(admin, store, lan);
  const sourceId = randomUUID();
  let sequence = 0;
  const publish = (grantId: string, page: number, changes: object = {}) => admin.inject({
    method: 'PATCH', url: '/api/meetings/' + id + '/interaction/pdf-page',
    payload: {
      entryVersion: entry.qrVersion, grantId, assetId: source.id, page, sourceId,
      sequence: ++sequence, expectedVersion: lan.snapshot(id).pdfWriteVersion, ...changes,
    },
  });
  const enable = () => lan.setCourseFollowing(id, entry.qrVersion, true);
  const grant = async () => (await expectStatus(phone.state(token), 200)).course.id as string;
  const read = (id: string, query = '', signal = AbortSignal.timeout(2_000)) =>
    fetch(new URL('/api/participant/course/' + id + query, entry.url), {
      headers: { Authorization: 'Bearer ' + token, Connection: 'close' }, signal,
    });

  const started = enable();
  const first = await grant();
  assert.equal(started.pdfAssetId, source.id);
  assert.equal(started.pdfGrantId, first);
  assert.equal(started.pdfPage, 1);
  assert.equal(started.pdfPageRevision, 0);
  assert.equal(started.pdfWriteVersion, 0);
  const firstPage = await expectStatus(phone.state(token), 200);
  assert.equal(firstPage.pdfPage, 1);
  assert.equal(firstPage.pdfPageRevision, 0);
  assert.equal(Object.hasOwn(firstPage, 'pdfAssetId'), false);
  assert.equal(Object.hasOwn(firstPage, 'pdfWriteVersion'), false);
  assert.equal((await read(first, '?page=0')).status, 400);
  assert.equal((await read(first, '?page=1&page=2')).status, 400);
  assert.equal((await expectStatus(read(first, '?page=2'), 409)).code, 'PDF_PAGE_CHANGED');
  assert.equal((await publish(first, 0)).statusCode, 400);
  assert.equal((await publish(first, 2, { extra: true })).statusCode, 400);
  assert.equal((await publish(first, 2, { expectedVersion: undefined })).statusCode, 400);
  assert.equal((await publish(first, 2, { expectedVersion: -1 })).statusCode, 400);
  assert.equal((await publish(first, 2, { sequence: 0 })).statusCode, 400);
  assert.equal((await publish(first, 2, { sourceId: 'invalid' })).statusCode, 400);
  assert.equal((await publish(first, 2, { assetId: randomUUID() })).statusCode, 404);
  assert.equal(handles.length, 0);
  complete = () => ({ png, pageCount: 2 });
  for (const query of ['', '?page=1']) {
    const response = await read(first, query);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Pdf-Pages'), '2');
    assert.equal(response.headers.get('Content-Type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  assert.deepEqual(pages, [1, 1]);

  const previousStarted = deferred<AbortSignal>();
  onRender = previousStarted.resolve;
  complete = undefined;
  const oldPage = read(first);
  const oldPageSignal = await previousStarted.promise;
  complete = () => ({ png, pageCount: 2 });
  assert.deepEqual((await publish(first, 2)).json(), { page: 2, revision: 1, version: 1 });
  assert.equal(oldPageSignal.aborted, true);
  assert.equal((await expectStatus(oldPage, 409)).code, 'PDF_PAGE_CHANGED');
  assert.equal((await expectStatus(phone.state(token), 200)).pdfPage, 2);
  assert.equal(lan.snapshot(id).pdfPageRevision, 1);
  const pageTwo = await read(first);
  assert.equal(pageTwo.headers.get('X-Pdf-Pages'), '2');
  assert.deepEqual(Buffer.from(await pageTwo.arrayBuffer()), png);
  assert.deepEqual(pages, [1, 1, 1, 2, 2]);
  assert.equal((await publish(first, 3)).statusCode, 404);
  assert.equal((await expectStatus(phone.state(token), 200)).pdfPage, 2);

  const otherSource = randomUUID();
  const stale = await publish(first, 1, { expectedVersion: 0, sourceId: otherSource, sequence: 1 });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'PDF_PAGE_CHANGED');
  assert.equal((await expectStatus(phone.state(token), 200)).pdfPage, 2);

  const slow = deferred<AbortSignal>();
  complete = (page, signal) => {
    if (page === 2) return { png, pageCount: 2 };
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      slow.resolve(signal);
    });
  };
  const superseded = publish(first, 1);
  const slowSignal = await slow.promise;
  const samePreviewOutOfOrder = await publish(first, 2, { sequence: sequence - 1 });
  assert.equal(samePreviewOutOfOrder.statusCode, 409);
  const staleOtherPreview = await publish(first, 2, { expectedVersion: 0, sourceId: otherSource, sequence: 2 });
  assert.equal(staleOtherPreview.statusCode, 409);
  assert.equal(slowSignal.aborted, false);
  assert.deepEqual((await publish(first, 2)).json(), { page: 2, revision: 1, version: 2 });
  assert.equal(slowSignal.aborted, true);
  assert.equal((await superseded).json().code, 'PDF_PAGE_CHANGED');
  assert.equal((await expectStatus(phone.state(token), 200)).pdfPage, 2);
  complete = () => ({ png, pageCount: 2 });
  const beforeNoop = await publish(first, 1, { expectedVersion: 1, sourceId: otherSource, sequence: 3 });
  assert.equal(beforeNoop.statusCode, 409);
  assert.deepEqual((await publish(first, 1, { expectedVersion: 1 })).json(), { page: 1, revision: 2, version: 3 });
  const returnedPage = await expectStatus(phone.state(token), 200);
  assert.equal(returnedPage.course.id, firstPage.course.id);
  assert.equal(returnedPage.pdfPage, firstPage.pdfPage);
  assert.equal(returnedPage.pdfPageRevision, firstPage.pdfPageRevision + 2);

  const crossPreviewStarted = deferred<AbortSignal>();
  let finishCrossPreview!: () => void;
  complete = (_page, signal) => new Promise((resolve, reject) => {
    finishCrossPreview = () => resolve({ png, pageCount: 2 });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    crossPreviewStarted.resolve(signal);
  });
  const crossPreview = publish(first, 2, { sourceId: otherSource, sequence: 4 });
  const crossPreviewSignal = await crossPreviewStarted.promise;
  try {
    assert.equal((await publish(first, 1, { expectedVersion: 2 })).statusCode, 409);
    assert.equal(crossPreviewSignal.aborted, false);
  } finally {
    finishCrossPreview();
  }
  assert.deepEqual((await crossPreview).json(), { page: 2, revision: 3, version: 4 });
  assert.equal((await publish(first, 2, { expectedVersion: 3 })).statusCode, 409);
  assert.equal((await publish(first, 2, { expectedVersion: 5 })).statusCode, 409);
  const resumed = await publish(first, 2);
  assert.deepEqual(resumed.json(), { page: 2, revision: 3, version: 5 });
  assert.equal((await publish(first, 2, { expectedVersion: 3 })).statusCode, 409);
  const adminSnapshot = await admin.inject({ method: 'GET', url: '/api/meetings/' + id + '/interaction/entry' });
  assert.equal(adminSnapshot.statusCode, 200);
  assert.equal(adminSnapshot.json().pdfAssetId, source.id);
  assert.equal(adminSnapshot.json().pdfWriteVersion, 5);
  complete = undefined;

  const revokedStarted = deferred<AbortSignal>();
  onRender = revokedStarted.resolve;
  const revoked = read(first);
  const revokeSignal = await revokedStarted.promise;
  const disabled = lan.setCourseFollowing(id, entry.qrVersion, false);
  assert.equal(Object.hasOwn(disabled, 'pdfAssetId'), false);
  assert.equal(revokeSignal.aborted, true);
  assert.equal((await revoked).status, 404);
  const restarted = enable();
  const second = await grant();
  assert.notEqual(second, first);
  assert.equal(restarted.pdfAssetId, source.id);
  assert.equal(restarted.pdfGrantId, second);
  assert.equal(lan.snapshot(id).pdfPageRevision, 0);
  assert.equal(lan.snapshot(id).pdfWriteVersion, 0);
  const freshPage = await expectStatus(phone.state(token), 200);
  assert.equal(freshPage.pdfPage, 1);
  assert.equal(freshPage.pdfPageRevision, 0);
  assert.equal(Object.hasOwn(freshPage, 'pdfAssetId'), false);
  assert.equal((await read(first)).status, 404);
  assert.equal((await publish(first, 1)).statusCode, 404);

  const disconnectStarted = deferred<AbortSignal>();
  const disconnected = deferred<void>();
  onRender = disconnectStarted.resolve;
  const controller = new AbortController();
  const request = assert.rejects(read(second, '', controller.signal));
  const disconnectSignal = await disconnectStarted.promise;
  disconnectSignal.addEventListener('abort', () => disconnected.resolve(), { once: true });
  controller.abort();
  await request;
  await disconnected.promise;
  await Promise.all(closes);
  assert.ok(handles.every(file => file.fd === -1));
});

test('phones follow only the current rendered DOC and DOCX page', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-word-follow-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, 'fixture');
  const original = Buffer.from('private Word original');
  await writeFile(path, original);
  const assets = [
    { name: 'fixture.doc', mime: 'application/msword' },
    { name: 'fixture.DOCX', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  ].map(({ name, mime }): Asset => ({ id: randomUUID(), name, mime, purpose: 'course', kind: 'word',
    size: original.length, checksum: 'private', available: true, createdAt: 'private' }));
  let selected = assets[0];
  const layout = () => ({
    appearance: { backgroundColor: '#fff', backgroundId: null, inputStyle: 'rounded' as const },
    frequentSidebar: null, studentProfileSidebar: null, displayCourseId: selected.id,
  });
  const getMetadata = (assetId: string) => assets.find(asset => asset.id === assetId);
  const ready = deferred<AbortSignal>();
  const release = deferred<void>();
  const handles: FileHandle[] = [];
  let holdDocRender = false;
  const { lan, store, id, command } = setup(t, {
    layout,
    backgroundAssets: {
      getMetadata,
      async openContent(assetId) {
        const asset = getMetadata(assetId);
        if (!asset) return;
        const file = await open(path);
        handles.push(file);
        return { file, asset };
      },
    },
    async renderWordPage(file: FileHandle, format: 'doc' | 'docx', page: number, signal: AbortSignal) {
      assert.ok(handles.includes(file));
      if (holdDocRender && format === 'doc') {
        ready.resolve(signal);
        await release.promise;
      }
      return { png: Buffer.from(`${format} page ${page}`), pageCount: 2 };
    },
  });
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const root = new URL(entry.url).origin;
  const read = (grantId: string, page: number, bearer: string | null = token) => fetch(`${root}/api/participant/course/${grantId}?page=${page}`, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {}, signal: AbortSignal.timeout(2_000),
  });
  const admin = Fastify();
  t.after(() => admin.close());
  registerInteractionRoutes(admin, store, lan);
  const sourceId = randomUUID();
  let sequence = 0;
  const publish = (grantId: string, expectedVersion: number, page: number) => admin.inject({
    method: 'PATCH', url: `/api/meetings/${id}/interaction/pdf-page`, payload: {
      entryVersion: entry.qrVersion, grantId, assetId: selected.id, expectedVersion, page, sourceId, sequence: ++sequence,
    },
  });

  const enabled = lan.setCourseFollowing(id, entry.qrVersion, true);
  assert.equal(enabled.pdfAssetId, selected.id);
  const first = await expectStatus(phone.state(token), 200);
  assert.deepEqual(first.course, { id: enabled.pdfGrantId, name: selected.name, kind: 'word' });
  const grant = first.course.id as string;
  assert.equal(first.pdfPage, 1);
  assert.equal((await read(grant, 1, null)).status, 401);
  assert.equal((await read(selected.id, 1)).status, 404);
  assert.equal((await read(grant, 2)).status, 409);
  assert.deepEqual((await publish(grant, 0, 2)).json(), { page: 2, revision: 1, version: 1 });
  assert.equal((await read(grant, 1)).status, 409);
  const page = await read(grant, 2);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'image/png');
  assert.equal(page.headers.get('x-pdf-pages'), '2');
  assert.equal(await page.text(), 'doc page 2');

  holdDocRender = true;
  const late = read(grant, 2);
  try {
    const signal = await Promise.race([ready.promise, late]);
    assert.ok(signal instanceof AbortSignal);
    selected = assets[1];
    const second = await expectStatus(phone.state(token), 200);
    assert.notEqual(second.course.id, grant);
    assert.equal(second.course.name, selected.name);
    assert.equal(second.pdfPage, 1);
    assert.equal(signal.aborted, true);
    assert.equal(await (await read(second.course.id, 1)).text(), 'docx page 1');
    lan.setCourseFollowing(id, entry.qrVersion, false);
    assert.equal((await read(second.course.id, 1)).status, 404);
  } finally {
    release.resolve();
  }
  assert.equal((await late).status, 404);
});

test('LAN Word following requires the Word renderer even when PDF rendering is available', async t => {
  const asset: Asset = {
    id: randomUUID(), name: 'fixture.doc', mime: 'application/msword', purpose: 'course', kind: 'word',
    size: 20, checksum: 'private', available: true, createdAt: 'private',
  };
  const { lan, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null, displayCourseId: asset.id,
    }),
    backgroundAssets: { getMetadata: () => asset, async openContent() { assert.fail('Word original opened'); } },
    async renderPdfPage() { assert.fail('Word opened with the PDF renderer'); },
  });
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const state = lan.setCourseFollowing(id, entry.qrVersion, true);
  assert.equal(state.pdfGrantId, undefined);
  assert.equal((await expectStatus(phone.state(token), 200)).course, null);
});

test('participants can self-fill an interaction nickname that signs their questions without touching student binding', async t => {
  const { lan, id, command } = setup(t);
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();

  // 未填写时 state 回显 null，作业绑定状态不受影响。
  assert.equal((await expectStatus(phone.state(token), 200)).profile, null);
  const saved = await expectStatus(phone.profile(token, { name: '  张三  ', className: '设计 2 班' }), 200);
  assert.deepEqual(saved, { profile: { name: '张三', className: '设计 2 班' } });
  assert.deepEqual((await expectStatus(phone.state(token), 200)).profile, { name: '张三', className: '设计 2 班' });

  // 提问自动带上昵称快照，匿名参与者的其他提问不带昵称。
  const signed = await expectStatus(phone.submit(token, { clientMessageId: randomUUID(), text: '带名字的提问' }), 200);
  assert.equal(signed.authorName, '张三');
  const other = await phone.join();
  const anonymous = await expectStatus(phone.submit(other, { clientMessageId: randomUUID(), text: '匿名提问' }), 200);
  assert.equal('authorName' in anonymous, false);

  // 清空昵称：回执与 state 都回 null，已发出的提问签名不变。
  const cleared = await expectStatus(phone.profile(token, { name: '', className: '' }), 200);
  assert.deepEqual(cleared, { profile: null });
  assert.equal((await expectStatus(phone.state(token), 200)).profile, null);
  assert.equal((await expectStatus(phone.state(other), 200)).questions.find((q: { id: string }) => q.id === signed.id), undefined);
  const signedAgain = (await expectStatus(phone.state(token), 200)).questions.find((q: { id: string }) => q.id === signed.id);
  assert.equal(signedAgain.authorName, '张三');

  // 非法昵称被拒绝。
  assert.equal((await phone.profile(token, { name: 123, className: '' })).status, 400);
  assert.equal((await phone.profile(token, { name: 'a\nb', className: '' })).status, 400);
});

test('an admin publishes a classwork card and students receive and submit against it, while non-admins cannot publish', async t => {
  const adminStudent = randomUUID();
  const normalStudent = randomUUID();
  let publication: { id: string; title: string; instructions: string; publishedAt: number } | undefined;
  const submissions: Array<{ studentId: string; title: string; body: string; publicationId?: unknown }> = [];
  const assignments = {
    hasStudent: (value: string) => value === adminStudent || value === normalStudent,
    readPublication: () => publication && { ...publication },
    publishClasswork: (_meetingId: string, title: string, instructions: string, publishedAt: number) => {
      publication = { id: randomUUID(), title, instructions, publishedAt };
      return { ...publication };
    },
    withdrawClasswork: (_meetingId: string, publicationId: unknown, _at: number) => {
      void _at;
      if (publication?.id === publicationId) publication = undefined;
    },
    listParticipant: () => ({
      records: submissions.map((entry, index) => ({
        id: 'sub-' + index, title: entry.title, body: entry.body, submittedAt: 1000 + index,
      })),
      total: submissions.length, page: 1, pageSize: 100,
    }),
    createParticipant: (_meetingId: string, studentId: string, _clientId: string, title: string, body: string,
      submittedAt: number, publicationId?: string) => {
      submissions.push({ studentId, title, body, ...(publicationId ? { publicationId } : {}) });
      void submittedAt;
      return { id: 'sub-' + (submissions.length - 1) };
    },
  };
  const classworkSession = createClassworkSession({ meetingId: 'ignored', assignments });
  const { lan, id, command } = setup(t, {
    layout: () => ({
      appearance: { backgroundColor: '#ffffff', backgroundId: null, inputStyle: 'rounded' },
      frequentSidebar: null, studentProfileSidebar: null,
    }),
    classwork: () => classworkSession,
    studentRoster: () => [
      { id: adminStudent, name: '管理员', className: '教师', admin: true, avatar: 'student-1' as const },
      { id: normalStudent, name: '学生', className: '一班', avatar: 'student-2' as const },
    ],
    isAdmin: studentId => studentId === adminStudent,
    readStudentProfile: studentId => ({
      name: studentId === adminStudent ? '管理员' : '学生', className: studentId === adminStudent ? '教师' : '一班',
      avatar: studentId === adminStudent ? 'student-1' as const : 'student-2' as const,
    }),
  });
  command('start');
  const entry = await lan.start(id, address);
  const phone = participant(entry);

  // 管理员面板脚本已随参与页静态资源提供。
  const asset = await fetch(new URL('/participant-admin.js', entry.url).toString(), { signal: AbortSignal.timeout(2000) });
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /classwork\/publication/);

  // 手机参与页与桌面共用内置离线字体：局域网服务自行提供 /fonts 且 CSP 允许同源字体。
  const fontsCss = await fetch(new URL('/fonts/fonts.css', entry.url).toString(), { signal: AbortSignal.timeout(2000) });
  assert.equal(fontsCss.status, 200);
  assert.match(fontsCss.headers.get('content-type') ?? '', /text\/css/);
  assert.match(await fontsCss.text(), /@font-face/);
  const fontFile = await fetch(new URL('/fonts/inter-latin-wght-normal.woff2', entry.url).toString(), { signal: AbortSignal.timeout(2000) });
  assert.equal(fontFile.status, 200);
  assert.match(fontFile.headers.get('content-type') ?? '', /font\/woff2/);
  assert.ok((await fontFile.arrayBuffer()).byteLength > 1000);
  assert.equal((await fetch(new URL('/fonts/not-a-font.woff', entry.url).toString(), { signal: AbortSignal.timeout(2000) })).status, 404);
  const participantPage = await fetch(new URL('/p', entry.url).toString(), { signal: AbortSignal.timeout(2000) });
  assert.match(participantPage.headers.get('content-security-policy') ?? '', /font-src 'self'/);

  const adminToken = await phone.join();
  const studentToken = await phone.join();
  const otherToken = await phone.join();

  // 管理员与学生的 state 都带真实 isAdmin（服务端按绑定学生判定）。
  await expectStatus(phone.bindStudent(adminToken, adminStudent), 200);
  await expectStatus(phone.bindStudent(studentToken, normalStudent), 200);
  assert.equal((await expectStatus(phone.state(adminToken), 200)).isAdmin, true);
  assert.equal((await expectStatus(phone.state(studentToken), 200)).isAdmin, false);

  // 未绑定学生不能发布。
  const unbound = await expectStatus(phone.publishClasswork(otherToken, { title: 'x', instructions: 'y' }), 403);
  assert.equal(unbound.code, 'ADMIN_REQUIRED');

  // 普通学生也不能发布（服务端实时判定，不信任前端）。
  const denied = await expectStatus(phone.publishClasswork(studentToken, { title: 'x', instructions: 'y' }), 403);
  assert.equal(denied.code, 'ADMIN_REQUIRED');

  // 管理员发布：自动开放随堂作业，返回发布的作业卡。
  const published = await expectStatus(phone.publishClasswork(adminToken, {
    title: '第三单元练习', instructions: '完成配色三组对比并说明理由',
  }), 200);
  assert.equal(published.publication.title, '第三单元练习');
  assert.equal(published.publication.instructions, '完成配色三组对比并说明理由');
  assert.ok(published.publication.id);

  // 学生端 state 收到同一张作业卡（共享 session + DB 持久化模型）。
  const studentState = await expectStatus(phone.state(studentToken), 200);
  assert.equal(studentState.classwork.bound, true);
  assert.equal(studentState.classwork.publication.id, published.publication.id);
  // 管理员同样收到发布的作业卡；学生身份唯一：同一档案同一时刻只允许一台手机登录，
  // 另一台手机再选同一管理员档案会被拒绝，等旧手机释放后才能重新选择。
  const adminState = await expectStatus(phone.state(adminToken), 200);
  assert.equal(adminState.classwork.bound, true);
  assert.equal(adminState.classwork.publication.id, published.publication.id);
  const secondAdminToken = await phone.join();
  const secondBind = await expectStatus(phone.bindStudent(secondAdminToken, adminStudent), 409);
  assert.equal(secondBind.code, 'STUDENT_ALREADY_BOUND');
  assert.equal((await expectStatus(phone.state(secondAdminToken), 200)).classwork.bound, false);

  // 学生按作业卡要求填写并提交，带 publicationId 留痕。
  const submitted = await expectStatus(phone.submitClasswork(studentToken, {
    clientSubmissionId: randomUUID(), title: '第三单元练习', body: '按三组对比完成', publicationId: published.publication.id,
  }), 200);
  assert.ok(submitted.id);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].publicationId, published.publication.id);
  assert.equal(submissions[0].studentId, normalStudent);

  // 管理员撤回后，学生端 state 不再有作业卡。
  const withdrawn = await expectStatus(phone.withdrawClasswork(adminToken, { publicationId: published.publication.id }), 200);
  assert.equal(withdrawn.publication, null);
  assert.equal((await expectStatus(phone.state(studentToken), 200)).classwork.publication, undefined);

  // 课间休息不接收写入：暂停期间管理员不能发布作业卡，学生也不能提交。
  command('pause');
  const pausedPublish = await expectStatus(phone.publishClasswork(adminToken, {
    title: '暂停时发布', instructions: '暂停期间发布的要求',
  }), 409);
  assert.equal(pausedPublish.code, 'INTERACTION_PAUSED');
  const pausedSubmit = await expectStatus(phone.submitClasswork(studentToken, {
    clientSubmissionId: randomUUID(), title: '暂停时提交', body: '暂停期间提交',
  }), 409);
  assert.equal(pausedSubmit.code, 'INTERACTION_PAUSED');
  assert.equal(submissions.length, 1);
  // 恢复上课后照常发布与提交；只有本场结束才失效。
  command('resume');
  const resumedPublish = await expectStatus(phone.publishClasswork(adminToken, {
    title: '恢复后发布', instructions: '恢复后的要求',
  }), 200);
  const resumedSubmit = await expectStatus(phone.submitClasswork(studentToken, {
    clientSubmissionId: randomUUID(), title: '恢复后发布', body: '恢复后提交', publicationId: resumedPublish.publication.id,
  }), 200);
  assert.ok(resumedSubmit.id);
  command('end');
  assert.equal((await phone.publishClasswork(adminToken, { title: 'x', instructions: 'y' })).status, 410);
});

test('interaction entry and phone identity survive a process restart (same invite, qrVersion and token)', async t => {
  // 模拟进程重启：同一个持久化 db，新建独立的 store 与 lan 实例。
  const db = new DatabaseSync(':memory:');
  const meetings = createMeetingStore(db, () => false);
  const id = meetings.getCurrent().id;
  const time = 0;
  const firstStore = createInteractionStore(db);
  const first = createLanInteraction(firstStore, () => [{ name: 'test', address, netmask: '255.255.255.255' }], () => time);
  t.after(async () => { await first.shutdown(); db.close(); });

  const entry = await first.start(id, address);
  const phone = participant(entry);
  const token = await phone.join();
  const token2 = await phone.join();
  const firstState = await expectStatus(phone.state(token), 200);
  assert.equal(firstState.meeting.id, id);

  // 未点「关闭入口」：重建实例后复用同一二维码与同一份入口。
  const secondStore = createInteractionStore(db);
  const second = createLanInteraction(secondStore, () => [{ name: 'test', address, netmask: '255.255.255.255' }], () => time);
  t.after(async () => { await second.shutdown(); });
  const reopened = await second.start(id, address);
  // LAN 监听端口重启后会变，但邀请码（hash）与二维码版本必须稳定，手机身份才不断线。
  assert.equal(new URL(reopened.url).hash, new URL(entry.url).hash, '重启后邀请码不变');
  assert.equal(reopened.qrVersion, entry.qrVersion, '重启后二维码版本不变');

  // 旧 token 仍可用：内存身份为空也能从持久化恢复，且署名/绑定身份不丢。
  const restored = participant(reopened);
  const restoredState = await expectStatus(restored.state(token), 200);
  assert.equal(restoredState.meeting.id, id);
  await expectStatus(restored.state(token2), 200);
  await expectStatus(restored.profile(token, { name: '持久化署名', className: '' }), 200);
  const afterProfile = await expectStatus(restored.state(token), 200);
  assert.equal(afterProfile.profile?.name, '持久化署名');

  // 主持人关掉互动再打开：入口只是停止接入，不作废凭证。
  // 手机在关闭期间刷新/断线重连后仍要能回到同一身份，不必重新扫码。
  await second.stop(id);
  const fresh = await second.start(id, address);
  assert.equal(new URL(fresh.url).hash, new URL(entry.url).hash, '重开后邀请码不变，老链接仍有效');
  assert.equal(fresh.qrVersion, entry.qrVersion, '重开后二维码版本不变');
  // 重开端口会复用同一个监听地址：连接池里的旧 keep-alive 套接字可能先失败一次，
  // 真实手机同样按轮询重试，这里模拟一次重试。
  const backState = await expectStatus(participant(fresh).state(token), 200);
  assert.equal(backState.meeting.id, id);
  assert.equal(backState.profile?.name, '持久化署名', '重开后署名与绑定身份都还在');

  // 只有档案被删除才真正作废：旧 token 立刻失效，手机需要新的互动码。
  await second.forgetMeeting(id);
  const discarded = await second.start(id, address).catch(() => null);
  if (discarded) await expectStatus(participant(discarded).state(token), 401);
});
