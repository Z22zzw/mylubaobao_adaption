import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingCommand, MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createApp } from '../../app.ts';
import type { ModelChatMessage } from '../agent/local-chat-model.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionBot } from './interaction-bot.ts';
import { createInteractionStore } from './interaction-store.ts';

type Action<T = MeetingCommand> = T extends MeetingCommand ? Omit<T, 'requestId' | 'expectedRevision'> : never;

function fakeStream(reply: string, gated = false) {
  const calls: ModelChatMessage[][] = [];
  const gates: Array<() => void> = [];
  const stream = (async function* (_provider: unknown, messages: ModelChatMessage[]) {
    calls.push(messages);
    if (gated) await new Promise<void>(resolve => { gates.push(resolve); });
    yield reply;
  }) as unknown as Parameters<typeof createInteractionBot>[0]['stream'] & object;
  const release = () => { while (gates.length) gates.shift()!(); };
  return { stream, calls, gates, release };
}

function open(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const apply = (meeting: MeetingSnapshot, action: Action) => meetings.applyCommand(meeting.id, {
    ...action, expectedRevision: meeting.revision, requestId: randomUUID(),
  });
  return { db, meetings, store, apply };
}

test('提问查询与语音回答：按 id/序号/参与者定位，幂等复用回复，日志只记目标 id 与结果', async t => {
  const { meetings, store, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const q1 = store.submit(running.id, 'p-a', 'm-1', '为什么分子要同时乘同一个数？', undefined, '张三');
  const q2 = store.submit(running.id, 'p-a', 'm-2', '约分是什么意思？', undefined, '张三');
  const q3 = store.submit(running.id, 'p-b', 'm-3', '什么叫最简分数？', undefined, '李四');
  assert.equal(store.question(running.id, q1.id)?.text, q1.text);
  assert.equal(store.question(running.id, randomUUID()), null);
  assert.equal(store.questionBySequence(running.id, 2)?.id, q2.id);
  assert.equal(store.questionBySequence(running.id, 99), null);
  assert.equal(store.latestOwnQuestion(running.id, 'p-a')?.id, q2.id, '举手者取最新一条提问');
  assert.equal(store.latestOwnQuestion(running.id, 'p-x'), null);
  assert.equal(store.questionOwner(running.id, q3.id), 'p-b');
  assert.equal(store.botReply(running.id, q1.id), null);

  const { stream, calls } = fakeStream('**分数大小不变。**');
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const bot = createInteractionBot({
    store, stream, readCredential: () => 'sk-test',
    log: (event, detail) => { logs.push({ event, detail }); },
  });
  t.after(() => bot.shutdown());
  assert.equal(bot.snapshot(running.id).available, true);

  const first = await bot.replyToQuestion(running.id, q2.id, { trigger: 'voice' });
  assert.equal(first.status, 'replied');
  assert.equal(first.questionId, q2.id);
  assert.equal(first.questionSequence, 2);
  assert.deepEqual(first.reply, { authorName: '鲁宝宝', text: '@张三 分数大小不变。' });
  assert.equal(calls.length, 1);
  assert.deepEqual(store.botReply(running.id, q2.id), first.reply);
  const again = await bot.replyToQuestion(running.id, q2.id, { trigger: 'voice' });
  assert.equal(again.status, 'existing');
  assert.deepEqual(again.reply, first.reply);
  assert.equal(calls.length, 1, '已有回复直接复用，不重复调用模型');

  const voiceLogs = logs.filter(entry => entry.event === 'bot_voice_answer');
  assert.deepEqual(voiceLogs.map(entry => entry.detail), [
    { meetingId: running.id, questionId: q2.id, trigger: 'voice', result: 'replied' },
    { meetingId: running.id, questionId: q2.id, trigger: 'voice', result: 'existing' },
  ]);
  assert.equal('text' in voiceLogs[0].detail, false, '日志不记录识别文本');

  await assert.rejects(bot.replyToQuestion(running.id, randomUUID(), { trigger: 'voice' }),
    { statusCode: 404, code: 'QUESTION_NOT_FOUND' });
  const paused = apply(running, { action: 'pause' });
  await assert.rejects(bot.replyToQuestion(paused.id, q1.id, { trigger: 'voice' }),
    { statusCode: 409, code: 'INTERACTION_NOT_RUNNING' });
  assert.equal(logs.some(entry => entry.event === 'bot_voice_answer' && entry.detail.result === 'question_not_found'), true);
  assert.equal(logs.some(entry => entry.event === 'bot_voice_answer' && entry.detail.result === 'not_running'), true);

  // 回答结果进入既有展示/流；举手者回答成功后标记为已回应（队列不再显示）。
  const resumed = apply(paused, { action: 'resume' });
  store.setRaiseEnabled(resumed.id, true);
  store.raiseHand(resumed.id, 'p-b', '李四');
  assert.equal(store.listRaises(resumed.id).length, 1);
  const third = await bot.replyToQuestion(resumed.id, q3.id, { trigger: 'voice' });
  assert.equal(third.status, 'replied');
  assert.equal(store.answeredRaise(resumed.id, 'p-b'), true);
  assert.equal(store.listRaises(resumed.id).length, 0);
  const shown = store.display(resumed.id);
  assert.deepEqual(shown.questions.find(item => item.id === q3.id)?.botReply, third.reply);
  assert.equal(shown.botMessages.some(message => message.questionId === q3.id && message.kind === 'reply'), true);
});

test('语音回答接口：提问 id / 举手者参与者 id 两种目标，幂等、举手标记已回应、无提问与状态边界', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-bot-answer-'));
  const address = '127.0.0.1';
  const { stream, calls, release } = fakeStream('**分数大小不变。**', true);
  const app = createApp({
    databasePath: join(dir, 'app.sqlite'), qianwenApiKey: 'sk-test.SYNTHETIC.botvoice',
    qianwenChatStream: stream as unknown as NonNullable<Parameters<typeof createApp>[0]['qianwenChatStream']>,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }],
  });
  t.after(async () => { try { await app.close(); } finally { await rm(dir, { recursive: true, force: true }); } });
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meetingPath = '/api/meetings/' + current.id;
  const interaction = meetingPath + '/interaction';
  const answerPath = interaction + '/bot/answer';
  const command = async (action: 'start' | 'pause' | 'resume' | 'end') => {
    const response = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
      action, requestId: randomUUID(), expectedRevision: current.revision,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  };
  await command('start');
  const opened = await app.inject({ method: 'POST', url: interaction + '/entry', payload: { address } });
  assert.equal(opened.statusCode, 200, opened.body);
  const snapshot = opened.json();
  const entryVersion = snapshot.entry.qrVersion;
  const joinUrl = new URL(snapshot.entry.url);
  const phone = (path: string, token: string, method: 'GET' | 'POST' | 'PUT', body?: object) =>
    fetch(joinUrl.origin + path, {
      method, signal: AbortSignal.timeout(2_000),
      headers: { Connection: 'close', Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const joinParticipant = async (name: string) => {
    const response = await fetch(joinUrl.origin + '/api/participant/join', {
      method: 'POST', signal: AbortSignal.timeout(2_000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: joinUrl.hash.slice(1) }),
    });
    assert.equal(response.status, 200);
    const token = (await response.json()).token as string;
    const profile = await phone('/api/participant/profile', token, 'PUT', { name, className: '一班' });
    assert.equal(profile.status, 200);
    return token;
  };
  const ask = async (token: string, text: string) => {
    const response = await phone('/api/participant/questions', token, 'POST', { clientMessageId: randomUUID(), text });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { id: string; sequence: number; text: string };
  };
  const waitCalls = async (count: number) => {
    const start = Date.now();
    while (calls.length < count) {
      if (Date.now() - start > 3_000) throw new Error('等待模型调用超时');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const answer = (body: object) => app.inject({ method: 'POST', url: answerPath, payload: body });

  const zhang = await joinParticipant('张三');
  const li = await joinParticipant('李四');
  const wang = await joinParticipant('王五');

  // 提问提交会自动排队一次回复；语音接口与其共用同一次在途生成，不重复调用模型。
  const qZhang = await ask(zhang, '为什么分子要同时乘同一个数？');
  await waitCalls(1);
  const pending = answer({ questionId: qZhang.id });
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const replied = await pending;
  assert.equal(replied.statusCode, 200, replied.body);
  const first = replied.json();
  assert.equal(first.status, 'replied');
  assert.equal(first.questionId, qZhang.id);
  assert.equal(first.questionSequence, 1);
  assert.equal(first.reply.authorName, '鲁宝宝');
  assert.match(first.reply.text, /^@张三 /);
  assert.match(first.reply.text, /分数大小不变/);
  assert.equal(calls.length, 1, '同一提问只生成一次');
  const display = (await app.inject(interaction + '/display')).json();
  assert.deepEqual(display.questions.find((item: { id: string }) => item.id === qZhang.id)?.botReply, first.reply);
  assert.equal(display.botMessages.some((message: { questionId?: string; kind: string }) =>
    message.questionId === qZhang.id && message.kind === 'reply'), true);

  // 重复指令幂等：返回已有回复，不再调用模型。
  const repeat = await answer({ questionId: qZhang.id });
  assert.equal(repeat.statusCode, 200, repeat.body);
  assert.equal(repeat.json().status, 'existing');
  assert.deepEqual(repeat.json().reply, first.reply);
  assert.equal(calls.length, 1);

  // 李四提问并举手：按参与者 id 回答其最新提问，成功后举手标记为已回应。
  const qLi = await ask(li, '什么叫最简分数？');
  await waitCalls(2);
  const raiseSwitch = await app.inject({ method: 'PATCH', url: interaction + '/raise', payload: { entryVersion, enabled: true } });
  assert.equal(raiseSwitch.statusCode, 200, raiseSwitch.body);
  assert.equal((await phone('/api/participant/raise', li, 'PUT', { raised: true })).status, 200);
  const raised = (await app.inject(interaction + '/display')).json().raises;
  assert.deepEqual(raised.map((item: { authorName: string }) => item.authorName), ['李四']);
  const liId = raised[0].participantId as string;
  const pendingLi = answer({ participantId: liId });
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const repliedLi = await pendingLi;
  assert.equal(repliedLi.statusCode, 200, repliedLi.body);
  const second = repliedLi.json();
  assert.equal(second.status, 'replied');
  assert.equal(second.questionId, qLi.id);
  assert.equal(second.questionSequence, 2);
  assert.match(second.reply.text, /^@李四 /);
  assert.equal(calls.length, 2);
  assert.deepEqual((await app.inject(interaction + '/display')).json().raises, [], '回答后举手已从队列移除');
  assert.deepEqual((await app.inject(interaction + '/feed')).json().raises, []);
  const repeatLi = await answer({ participantId: liId });
  assert.equal(repeatLi.statusCode, 200, repeatLi.body);
  assert.equal(repeatLi.json().status, 'existing');
  assert.equal(calls.length, 2);

  // 王五举手但还没提问：只提示，不调用模型、不伪造提问。
  assert.equal((await phone('/api/participant/raise', wang, 'PUT', { raised: true })).status, 200);
  const wangId = (await app.inject(interaction + '/display')).json().raises[0].participantId as string;
  const noQuestion = await answer({ participantId: wangId });
  assert.equal(noQuestion.statusCode, 404, noQuestion.body);
  assert.equal(noQuestion.json().code, 'RAISER_NO_QUESTION');
  assert.equal(calls.length, 2);

  // 请求校验与未知提问。
  for (const body of [{}, { questionId: qZhang.id, participantId: liId }, { questionId: 'abc' }, { participantId: 'abc' }]) {
    const bad = await answer(body);
    assert.equal(bad.statusCode, 400, JSON.stringify(body));
    assert.equal(bad.json().code, 'INVALID_BOT_ANSWER');
  }
  const missing = await answer({ questionId: randomUUID() });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'QUESTION_NOT_FOUND');

  // 课间与结束不可用。
  await command('pause');
  const paused = await answer({ questionId: qZhang.id });
  assert.equal(paused.statusCode, 409, paused.body);
  assert.equal(paused.json().code, 'INTERACTION_NOT_RUNNING');
  await command('resume');
  await command('end');
  const ended = await answer({ questionId: qZhang.id });
  assert.equal(ended.statusCode, 409, ended.body);
  assert.equal(ended.json().code, 'INTERACTION_NOT_RUNNING');
});
