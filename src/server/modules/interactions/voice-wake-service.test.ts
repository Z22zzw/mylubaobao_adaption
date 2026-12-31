import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AvatarAsset } from '../../../contracts/avatars.ts';
import type { BotAnswerResult, InteractionQuestion, InteractionRaise } from '../../../contracts/interaction.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { compactSpeech, createVoiceWakeService, detectVoiceWake, voiceWakeAliases } from './voice-wake-service.ts';

function question(id: string, sequence: number, authorName?: string, authorAvatar?: AvatarAsset): InteractionQuestion {
  return {
    id, sequence, text: `问题 ${sequence}`, createdAt: sequence,
    ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}),
  };
}

function setup(options: {
  phase?: MeetingPhase;
  questions?: InteractionQuestion[];
  raises?: InteractionRaise[];
  latestOwn?: InteractionQuestion | null;
  owner?: string | null;
  reply?: (meetingId: string, questionId: string) => Promise<BotAnswerResult>;
  collectMs?: number;
  noticeTtlMs?: number;
} = {}) {
  let phase: MeetingPhase = options.phase ?? 'running';
  let now = 1_000;
  const replyCalls: Array<{ meetingId: string; questionId: string }> = [];
  const answeredRaises: Array<{ meetingId: string; participantId: string }> = [];
  const logs: string[] = [];
  const service = createVoiceWakeService({
    readMeeting: () => ({ phase }),
    readQuestions: () => options.questions ?? [],
    readRaises: () => options.raises ?? [],
    latestOwnQuestion: () => options.latestOwn ?? null,
    questionOwner: () => options.owner ?? null,
    answeredRaise: (meetingId, participantId) => {
      answeredRaises.push({ meetingId, participantId });
      return true;
    },
    replyToQuestion: (meetingId, questionId) => {
      replyCalls.push({ meetingId, questionId });
      return options.reply
        ? options.reply(meetingId, questionId)
        : Promise.resolve({ questionId, questionSequence: 1, status: 'replied' });
    },
    log: event => { logs.push(event); },
    now: () => now,
    collectMs: options.collectMs ?? 8_000,
    noticeTtlMs: options.noticeTtlMs ?? 8_000,
  });
  return {
    service, replyCalls, answeredRaises, logs,
    setPhase: (next: MeetingPhase) => { phase = next; },
    advance: (ms: number) => { now += ms; },
  };
}

const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

test('语音唤醒：只认句首唤醒词与既定别名，不做泛化的「宝宝」', () => {
  assert.deepEqual(voiceWakeAliases, ['鲁班宝宝', '鲁宝宝', '卢宝宝', '陆宝宝', '路宝宝', '鹿宝宝', '小鲁', '学伴']);
  assert.deepEqual(detectVoiceWake('鹿宝宝，回答第1条提问'), { alias: '鹿宝宝', rest: '回答第1条提问' });
  assert.deepEqual(detectVoiceWake('鲁宝宝，回答张三的问题'), { alias: '鲁宝宝', rest: '回答张三的问题' });
  assert.deepEqual(detectVoiceWake(' 鲁 宝 宝 回答第2条提问'), { alias: '鲁宝宝', rest: '回答第2条提问' });
  assert.deepEqual(detectVoiceWake('鲁班宝宝'), { alias: '鲁班宝宝', rest: '' });
  assert.deepEqual(detectVoiceWake('小鲁，回答举手的同学'), { alias: '小鲁', rest: '回答举手的同学' });
  // 句中出现不唤醒（老师讲课时顺口提到鲁宝宝不算命令）；泛词「宝宝」不唤醒。
  assert.equal(detectVoiceWake('大家看鲁宝宝刚才说了什么'), null);
  assert.equal(detectVoiceWake('宝宝们坐好'), null);
  assert.equal(detectVoiceWake(''), null);
  assert.equal(compactSpeech('鲁宝宝，回答 张三 的问题。'), '鲁宝宝回答张三的问题');
});

test('语音唤醒：一句话直达命中姓名提问 → 调一次回复、命令句不落字幕', async () => {
  const f = setup({ questions: [question('q1', 1, '张三'), question('q2', 2, '李四')] });
  assert.equal(f.service.suppressPartial('m1', '鲁宝宝回答张三'), true);
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝，回答张三的问题'), true);
  await flush();
  assert.deepEqual(f.replyCalls, [{ meetingId: 'm1', questionId: 'q1' }]);
  const status = f.service.display('m1');
  assert.equal(status?.state, 'answered');
  assert.equal(status?.text, '回答张三的问题');
  assert.match(status?.message ?? '', /已请鲁宝宝回答/);
  assert.equal(f.service.suppressFinal('m1', '我们继续讲分数'), false);
});

test('语音唤醒：先喊唤醒词进入听写态，8 秒内下一句作为命令；取消与超时退出', async () => {
  const f = setup({ questions: [question('q1', 1, '张三'), question('q2', 2, '李四')], collectMs: 8_000 });
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝'), true);
  assert.equal(f.service.display('m1')?.state, 'listening');
  const found = f.service.suppressFinal('m1', '回答第 2 条提问');
  assert.equal(found, true);
  await flush();
  assert.deepEqual(f.replyCalls, [{ meetingId: 'm1', questionId: 'q2' }]);
  assert.equal(f.service.display('m1')?.state, 'answered');

  // 取消：喊醒后接「算了」直接退出，不调用模型。
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝'), true);
  assert.equal(f.service.suppressFinal('m1', '算了'), true);
  assert.equal(f.replyCalls.length, 1);
  assert.match(f.service.display('m1')?.message ?? '', /已取消/);

  // 超时：超过 8 秒后下一句不再当作命令，也不拦截。
  f.advance(1);
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝'), true);
  f.advance(8_001);
  assert.equal(f.service.display('m1'), undefined);
  assert.equal(f.service.suppressFinal('m1', '回答第 2 条提问'), false);
  assert.equal(f.replyCalls.length, 1);
});

test('语音唤醒：听写态里未匹配的讲解不吞掉（照常落字幕），并给出一次未匹配提示', () => {
  const f = setup();
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝'), true);
  assert.equal(f.service.suppressPartial('m1', '今天讲分数'), true);
  assert.equal(f.service.suppressFinal('m1', '今天讲分数的基本性质'), false);
  assert.equal(f.service.display('m1')?.state, 'none');
  assert.match(f.service.display('m1')?.message ?? '', /未匹配到指令/);
  assert.equal(f.replyCalls.length, 0);
});

test('语音唤醒：仅上课中生效；课间/结束清零且不拦截', () => {
  const f = setup({ phase: 'paused', questions: [question('q1', 1, '张三')] });
  assert.equal(f.service.suppressPartial('m1', '鲁宝宝回答张三'), false);
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答张三的问题'), false);
  assert.equal(f.replyCalls.length, 0);

  f.setPhase('running');
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝'), true);
  assert.equal(f.service.display('m1')?.state, 'listening');
  f.setPhase('paused');
  f.service.phaseChanged('m1', 'paused');
  assert.equal(f.service.display('m1'), undefined);
  assert.equal(f.service.suppressFinal('m1', '回答第1条提问'), false);
});

test('语音唤醒：无匹配 / 重名歧义 / 举手者无提问均不调用模型，只给提示', async () => {
  const duplicate = [
    question('q1', 1, '王五', 'student-1'), question('q2', 2, '王五', 'student-2'),
  ];
  const f = setup({ questions: duplicate });
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答王五的问题'), true);
  await flush();
  assert.equal(f.replyCalls.length, 0);
  assert.equal(f.service.display('m1')?.state, 'none');
  assert.match(f.service.display('m1')?.message ?? '', /多位同名/);

  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答赵六的问题'), true);
  await flush();
  assert.equal(f.replyCalls.length, 0);
  assert.match(f.service.display('m1')?.message ?? '', /没有找到赵六的提问/);

  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答举手的同学'), true);
  await flush();
  assert.match(f.service.display('m1')?.message ?? '', /当前没有同学举手/);
});

test('语音唤醒：回答举手的同学 → 取举手者最新提问，成功后标记举手已回应', async () => {
  const f = setup({
    questions: [question('q9', 9, '李四')],
    raises: [{ participantId: 'p1', authorName: '李四', raisedAt: 1 }],
    latestOwn: question('q9', 9, '李四'),
  });
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答举手的同学'), true);
  await flush();
  assert.deepEqual(f.replyCalls, [{ meetingId: 'm1', questionId: 'q9' }]);
  assert.deepEqual(f.answeredRaises, [{ meetingId: 'm1', participantId: 'p1' }]);
  assert.equal(f.service.display('m1')?.state, 'answered');
});

test('语音唤醒：回复失败显示 error 且不标记举手；提示按 TTL 自动消失', async () => {
  const f = setup({
    questions: [question('q1', 1, '张三')],
    noticeTtlMs: 50,
    reply: (_meetingId, questionId) => Promise.resolve({
      questionId, questionSequence: 1, status: 'failed', error: '本场鲁宝宝回复次数已达上限。',
    }),
  });
  assert.equal(f.service.suppressFinal('m1', '鲁宝宝回答张三的问题'), true);
  await flush();
  assert.equal(f.service.display('m1')?.state, 'error');
  assert.equal(f.service.display('m1')?.message, '本场鲁宝宝回复次数已达上限。');
  f.advance(51);
  assert.equal(f.service.display('m1'), undefined);
  assert.equal(f.answeredRaises.length, 0);
});
