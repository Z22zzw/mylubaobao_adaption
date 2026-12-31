import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botVoiceIntentLabel, parseBotVoiceCommand, resolveBotVoiceCommand } from './bot-voice-command.ts';

test('语音指挥解析：去除唤醒词、标点与客套词，识别姓名、第 N 条与举手三种句式', () => {
  assert.deepEqual(parseBotVoiceCommand('鲁宝宝，回答张三的问题'), { kind: 'name', name: '张三' });
  assert.deepEqual(parseBotVoiceCommand('请回答李四'), { kind: 'name', name: '李四' });
  assert.deepEqual(parseBotVoiceCommand('鲁宝宝 帮我 回答 举手的王五 的问题。'), { kind: 'name', name: '王五' });
  assert.deepEqual(parseBotVoiceCommand('回答第2条提问'), { kind: 'index', index: 2 });
  assert.deepEqual(parseBotVoiceCommand('小鲁，回答第 12 条问题'), { kind: 'index', index: 12 });
  assert.deepEqual(parseBotVoiceCommand('回答第十二条提问'), { kind: 'index', index: 12 });
  assert.deepEqual(parseBotVoiceCommand('回答第二十条提问'), { kind: 'index', index: 20 });
  assert.deepEqual(parseBotVoiceCommand('学伴，回答举手的同学'), { kind: 'raiser' });
  assert.deepEqual(parseBotVoiceCommand('回答举手的同学的问题'), { kind: 'raiser' });
  assert.deepEqual(parseBotVoiceCommand('回答举手'), { kind: 'raiser' });
});

test('语音指挥解析：自由对话、空指令与非法句式一律不匹配', () => {
  for (const input of ['', '   ', '鲁宝宝', '今天天气怎么样', '回答', '的问题', '回答第零条提问', '回答第1000条提问', '回答第100条提问吗', '回答一下']) {
    const intent = parseBotVoiceCommand(input);
    assert.equal(intent.kind, 'none', `${JSON.stringify(input)} 不应匹配：${JSON.stringify(intent)}`);
  }
  assert.equal(botVoiceIntentLabel({ kind: 'name', name: '张三' }), '回答张三的问题');
  assert.equal(botVoiceIntentLabel({ kind: 'index', index: 2 }), '回答第 2 条提问');
  assert.equal(botVoiceIntentLabel({ kind: 'raiser' }), '回答举手的同学');
  assert.equal(botVoiceIntentLabel({ kind: 'none' }), '');
});

test('语音指挥落点：姓名取最新提问、重名判歧义、第 N 条按序号、举手 0/1/多人分别处理', () => {
  const questions = [
    { id: 'q1', sequence: 1, authorName: '张三', authorAvatar: 'student-1' },
    { id: 'q2', sequence: 2, authorName: '李四', authorAvatar: 'student-2' },
    { id: 'q3', sequence: 3, authorName: '张三', authorAvatar: 'student-1' },
    { id: 'q4', sequence: 4, authorName: '王五', authorAvatar: 'student-3' },
    { id: 'q5', sequence: 5, authorName: '王五', authorAvatar: 'student-4' },
  ];
  assert.deepEqual(resolveBotVoiceCommand({ kind: 'name', name: '张三' }, { questions, raises: [] }),
    { kind: 'question', questionId: 'q3', label: '回答张三的问题' });
  const ambiguous = resolveBotVoiceCommand({ kind: 'name', name: '王五' }, { questions, raises: [] });
  assert.equal(ambiguous.kind, 'ambiguous');
  const missing = resolveBotVoiceCommand({ kind: 'name', name: '赵六' }, { questions, raises: [] });
  assert.equal(missing.kind, 'none');
  assert.match(missing.kind === 'none' ? missing.message : '', /没有找到赵六的提问/);
  assert.deepEqual(resolveBotVoiceCommand({ kind: 'index', index: 2 }, { questions, raises: [] }),
    { kind: 'question', questionId: 'q2', label: '回答第 2 条提问' });
  const noIndex = resolveBotVoiceCommand({ kind: 'index', index: 9 }, { questions, raises: [] });
  assert.equal(noIndex.kind, 'none');

  const noRaise = resolveBotVoiceCommand({ kind: 'raiser' }, { questions, raises: [] });
  assert.equal(noRaise.kind, 'none');
  const oneRaise = resolveBotVoiceCommand({ kind: 'raiser' }, { questions, raises: [{ participantId: 'p-li', authorName: '李四' }] });
  assert.deepEqual(oneRaise, { kind: 'participant', participantId: 'p-li', label: '回答李四的问题' });
  const manyRaise = resolveBotVoiceCommand({ kind: 'raiser' },
    { questions, raises: [{ participantId: 'p-li', authorName: '李四' }, { participantId: 'p-wang', authorName: '王五' }] });
  assert.equal(manyRaise.kind, 'ambiguous');
  // 姓名直呼时重名举手同样判歧义。
  const sameNameRaises = resolveBotVoiceCommand({ kind: 'name', name: '张三' },
    { questions, raises: [{ participantId: 'p-a', authorName: '张三' }, { participantId: 'p-b', authorName: '张三' }] });
  assert.equal(sameNameRaises.kind, 'ambiguous');
});
