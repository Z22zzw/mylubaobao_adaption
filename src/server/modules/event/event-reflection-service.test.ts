import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { qianwenBaseUrl, qianwenCredentialRef, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import type { ModelChatMessage } from '../agent/local-chat-model.ts';
import { createEventReflectionService, parseClusterResponse, parseReflectionResponse, ReflectionError } from './event-reflection-service.ts';

const provider: ProviderConfiguration = {
  id: randomUUID(), name: '千问共学模型', modelId: 'qwen-fixture', baseUrl: qianwenBaseUrl,
  protocol: 'openai-compatible', credentialRef: qianwenCredentialRef, credentialStatus: 'available',
  capabilities: ['chat'], revision: 1,
};

const transcript = [
  '我们过去把增长当成流量问题，但真正决定利润的是老客户的复购结构。',
  '张伟提到，他们把最优秀的交付团队放在了复购率最高的二十家企业上。',
  '复购率比新客转化率更能预测长期利润。',
];

function replyFixture(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    insight: '我意识到增长瓶颈不在获客，而在复购结构。',
    mindset: '我原本以为客户分层只是销售技巧，现在看作组织资源的配置方式。',
    practice: '我们是否把最优质的交付能力放在了高复购客户身上？',
    nextSteps: '下周梳理前二十位客户的交付投入与利润贡献。',
    facts: ['复购率比新客转化率更能预测长期利润', '这是模型编造的原文依据'],
    ...overrides,
  });
}

function service(reply: string | ((messages: ModelChatMessage[]) => string), credential?: string | null) {
  const calls: ModelChatMessage[][] = [];
  const stream = async function* (_provider: ProviderConfiguration, messages: ModelChatMessage[]) {
    calls.push(messages);
    const body = typeof reply === 'function' ? reply(messages) : reply;
    // 分两段吐出，验证流式拼接。
    yield body.slice(0, 20);
    yield body.slice(20);
  } as unknown as Parameters<typeof createEventReflectionService>[0]['stream'];
  const key = credential === null ? undefined : (credential ?? 'sk-test-key');
  return { ...createEventReflectionService({ getProvider: () => provider, stream, readCredential: () => key }), calls };
}

function contentOf(message: ModelChatMessage | undefined): string {
  return typeof message?.content === 'string' ? message.content : '';
}

test('解析四问结构并只保留可在定稿中逐字回溯的事实引用', () => {
  const parsed = parseReflectionResponse(replyFixture(), transcript);
  assert.equal(parsed.insight, '我意识到增长瓶颈不在获客，而在复购结构。');
  assert.deepEqual(parsed.facts, ['复购率比新客转化率更能预测长期利润']);
});

test('容忍代码围栏和前后说明文字', () => {
  const raw = '以下是结果：\n```json\n' + replyFixture() + '\n```\n希望有帮助。';
  assert.equal(parseReflectionResponse(raw, transcript).practice, '我们是否把最优质的交付能力放在了高复购客户身上？');
});

test('缺少任一维度时拒绝落地，不返回半成品', () => {
  assert.throws(() => parseReflectionResponse(replyFixture({ nextSteps: '' }), transcript),
    (error: unknown) => error instanceof ReflectionError && error.code === 'REFLECTION_INVALID_OUTPUT');
});

test('定稿不足时拒绝生成，不让模型凭空发挥', async () => {
  const svc = service(replyFixture());
  await assert.rejects(svc.generate({
    meetingTopic: '共学', segmentTitle: '分享', speaker: '', transcript: ['太短了'],
  }), (error: unknown) => error instanceof ReflectionError && error.code === 'REFLECTION_INSUFFICIENT_TRANSCRIPT');
  assert.equal(svc.calls.length, 0);
});

test('提示词以共学企业家视角发问，且把定稿作为唯一事实底座', async () => {
  const svc = service(replyFixture());
  const result = await svc.generate({
    meetingTopic: '企业家共学', segmentTitle: '复购增长', speaker: '张伟',
    transcript, audienceQuestions: ['复购怎么落地？'],
  });
  assert.equal(result.source.segments, 3);
  const system = contentOf(svc.calls[0]?.[0]);
  assert.match(system, /一同听课的企业家/);
  assert.match(system, /事实性表述必须能在定稿字幕中找到依据/);
  assert.match(system, /不复述议程/);
  const user = JSON.parse(contentOf(svc.calls[0]?.[1]) || '{}') as { finalizedCaptions: string[] };
  assert.deepEqual(user.finalizedCaptions, transcript);
});

test('缺少凭证时明确报配置错误，不伪造感悟', async () => {
  const svc = service(replyFixture(), null);
  await assert.rejects(svc.generate({
    meetingTopic: '共学', segmentTitle: '分享', speaker: '', transcript,
  }), (error: unknown) => error instanceof ReflectionError && error.code === 'REFLECTION_PROVIDER_INVALID');
});

test('语义聚类只接受合法且未重复的问题编号，并按支持人数汇总', async () => {
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const fake = randomUUID();
  const raw = JSON.stringify({ clusters: [
    { title: '现金流', summary: '关注回款周期', questionIds: [ids[0], ids[1], fake, ids[0]] },
    { title: '组织协同', summary: '', questionIds: [ids[2]] },
  ] });
  const svc = service(raw);
  const result = await svc.clusterQuestions([
    { id: ids[0]!, text: '现金流怎么管？', participantCount: 5 },
    { id: ids[1]!, text: '回款周期怎么缩短？', participantCount: 4 },
    { id: ids[2]!, text: '部门之间怎么配合？', participantCount: 3 },
  ], '圆桌');
  assert.equal(result.length, 2);
  assert.deepEqual(result[0]?.questionIds, [ids[0], ids[1]]);
  assert.equal(result[0]?.participantCount, 9);
});

test('问题少于两条时不做聚类调用', async () => {
  const svc = service('{"clusters":[]}');
  const result = await svc.clusterQuestions([{ id: randomUUID(), text: '一个问题', participantCount: 2 }], '分享');
  assert.deepEqual(result, []);
  assert.equal(svc.calls.length, 0);
});

test('解析聚类时过滤不存在的编号', () => {
  const valid = randomUUID();
  const parsed = parseClusterResponse(JSON.stringify({ clusters: [
    { title: '主题', summary: '摘要', questionIds: [valid, 'bogus'] },
  ] }), new Set([valid]));
  assert.deepEqual(parsed[0]?.questionIds, [valid]);
});
