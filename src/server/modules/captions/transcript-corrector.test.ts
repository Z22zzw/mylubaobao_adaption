import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import {
  buildCorrectionMessages, createModelCorrectionPropose, parseCorrectionProposal,
} from './transcript-corrector.ts';

const provider = (overrides: Partial<ProviderConfiguration> = {}): ProviderConfiguration => ({
  id: 'p1', revision: 1, name: '千问', baseUrl: 'https://example.invalid', modelId: 'qwen-flash',
  credentialRef: 'qianwen', credentialStatus: 'available', capabilities: ['chat'],
  ...overrides,
} as ProviderConfiguration);

test('解析纯 JSON 提议', () => {
  const proposal = parseCorrectionProposal('{"text":"明天开复盘会","confidence":0.9,"needsConfirm":false}');
  assert.equal(proposal?.text, '明天开复盘会');
  assert.equal(proposal?.confidence, 0.9);
  assert.equal(proposal?.needsConfirm, false);
});

test('解析被 Markdown 代码块包裹的提议', () => {
  const proposal = parseCorrectionProposal('```json\n{"text":"明天开复盘会"}\n```');
  assert.equal(proposal?.text, '明天开复盘会');
});

test('解析前后带解释文字的提议', () => {
  const proposal = parseCorrectionProposal('好的，修正如下：\n{"text":"明天开复盘会"}\n以上。');
  assert.equal(proposal?.text, '明天开复盘会');
});

test('非 JSON 输出视为无提议', () => {
  assert.equal(parseCorrectionProposal('这句没问题，不需要修改。'), null);
  assert.equal(parseCorrectionProposal(''), null);
  assert.equal(parseCorrectionProposal('{"confidence":0.9}'), null, '缺 text 必须拒绝');
});

test('非法 edits 条目被丢弃而不是整体报废', () => {
  const proposal = parseCorrectionProposal(JSON.stringify({
    text: '明天开复盘会',
    edits: [{ start: 3, end: 4, from: '副', to: '复' }, { start: 'x' }, null, 42],
  }));
  assert.equal(proposal?.edits?.length, 1);
  assert.equal(proposal?.edits?.[0].from, '副');
});

test('提示词消息包含主题、讲者与待校对文本', () => {
  const messages = buildCorrectionMessages('明天开副盘会', { topic: '季度复盘', speaker: '张伟', context: ['先看一下数据。'] });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  const user = String(messages[1].content);
  assert.ok(user.includes('季度复盘'));
  assert.ok(user.includes('张伟'));
  assert.ok(user.includes('先看一下数据。'));
  assert.ok(user.includes('明天开副盘会'));
});

test('缺少主题与讲者时不产生空行噪声', () => {
  const user = String(buildCorrectionMessages('明天开会', {}).at(1)?.content);
  assert.ok(!user.includes('\n\n'));
  assert.equal(user.trim(), '待校对本句：明天开会');
});

test('没有凭证时不创建语义提议函数：纠错自动降级为规则层', () => {
  const propose = createModelCorrectionPropose({
    listProviders: () => [provider()],
    stream: async function* () { yield '{"text":"x"}'; },
    readCredential: () => undefined,
  });
  assert.equal(propose, undefined);
});

test('没有可用模型时不发起请求', async () => {
  let called = false;
  const propose = createModelCorrectionPropose({
    listProviders: () => [provider({ credentialStatus: 'missing' })],
    stream: async function* () { called = true; yield '{"text":"x"}'; },
    readCredential: () => 'key',
  });
  const result = await propose!({ segmentId: 's', meetingId: 'm', rawText: '明天开会' });
  assert.equal(result, null);
  assert.equal(called, false);
});

test('有可用模型时拼接上下文并返回解析结果', async () => {
  let seenMessages: unknown;
  const propose = createModelCorrectionPropose({
    listProviders: () => [provider()],
    stream: async function* (_provider, messages) {
      seenMessages = messages;
      yield '{"text":"明天在黄浦区开会","confidence":0.88}';
    },
    readCredential: () => 'key',
    readMeetingContext: () => ({ topic: '选址讨论', speaker: '张伟' }),
  });
  const result = await propose!({ segmentId: 's', meetingId: 'm', rawText: '明天在黄蒲区开会', context: ['前一句。'] });
  assert.equal(result?.text, '明天在黄浦区开会');
  const messages = seenMessages as { content: unknown }[];
  assert.ok(String(messages[1].content).includes('选址讨论'));
  assert.ok(String(messages[1].content).includes('前一句。'));
});

test('模型返回无法解析的内容时按无提议处理，不污染定稿', async () => {
  const propose = createModelCorrectionPropose({
    listProviders: () => [provider()],
    stream: async function* () { yield '抱歉，我不确定。'; },
    readCredential: () => 'key',
  });
  assert.equal(await propose!({ segmentId: 's', meetingId: 'm', rawText: '明天开会' }), null);
});
