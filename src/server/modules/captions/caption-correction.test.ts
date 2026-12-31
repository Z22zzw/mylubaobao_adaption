import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaptionCorrector } from './caption-correction.ts';

const request = (rawText: string, extra: Record<string, unknown> = {}) => ({
  segmentId: 'seg-1', meetingId: 'meeting-1', rawText, ...extra,
});

test('没有语义提议时，规则层独立完成纠错', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const decision = await corrector.correct(request('明天开副盘会'));
  assert.equal(decision.correctedText, '明天开复盘会');
  assert.equal(decision.changed, true);
  assert.equal(decision.source, 'rules');
  assert.equal(decision.rawText, '明天开副盘会', '原文必须原样保留，供审计回溯');
});

test('没有任何可改之处时返回无改动，不产生空纠错', async () => {
  const corrector = createCaptionCorrector({ hotwords: ['复盘会'] });
  const decision = await corrector.correct(request('明天上午十点开会'));
  assert.equal(decision.changed, false);
  assert.equal(decision.source, 'none');
  assert.equal(decision.correctedText, '明天上午十点开会');
});

test('语义提议通过闸门时采用语义结果', async () => {
  const corrector = createCaptionCorrector({
    propose: async () => ({ text: '明天上午十点在黄浦区开会', confidence: 0.9 }),
  });
  const decision = await corrector.correct(request('明天上午十点在黄蒲区开会'));
  assert.equal(decision.correctedText, '明天上午十点在黄浦区开会');
  assert.equal(decision.source, 'semantic');
});

test('语义提议改数字时被闸门拦下，退回规则结果', async () => {
  const corrector = createCaptionCorrector({
    hotwords: ['复盘会'],
    propose: async () => ({ text: '预算 1200 元，明天开副盘会', confidence: 0.9 }),
  });
  const decision = await corrector.correct(request('预算 12000 元，明天开副盘会'));
  assert.equal(decision.changed, true);
  assert.equal(decision.source, 'rules');
  assert.ok(decision.correctedText.includes('12000'), '金额必须保持原样');
  assert.equal(decision.rejectedReason, 'protected_entity');
});

test('语义提议抛错时退回规则层，不影响成稿', async () => {
  const corrector = createCaptionCorrector({
    hotwords: ['复盘会'],
    propose: async () => { throw new Error('模型网关 502'); },
  });
  const decision = await corrector.correct(request('明天开副盘会'));
  assert.equal(decision.correctedText, '明天开复盘会');
  assert.equal(decision.source, 'rules');
});

test('语义提议超时时按无提议处理', async () => {
  const corrector = createCaptionCorrector({
    hotwords: ['复盘会'],
    timeoutMs: 20,
    propose: () => new Promise(() => { /* 永不返回 */ }),
  });
  const decision = await corrector.correct(request('明天开副盘会'));
  assert.equal(decision.correctedText, '明天开复盘会');
  assert.equal(decision.source, 'rules');
});

test('语义层判为实体歧义时只透传 needsConfirm，不改写文本', async () => {
  const corrector = createCaptionCorrector({
    propose: async () => ({ text: '明天的会由张伟主持', confidence: 0.9, needsConfirm: true }),
  });
  const decision = await corrector.correct(request('明天的会由张玮主持'));
  assert.equal(decision.needsConfirm, true);
  assert.equal(decision.correctedText, '明天的会由张玮主持', '歧义未确认前不能静默改人名');
});

test('语义置信度不足时不落地，标记待确认', async () => {
  const corrector = createCaptionCorrector({
    minConfidence: 0.8,
    propose: async () => ({ text: '明天上午十点在黄浦区开会', confidence: 0.4 }),
  });
  const decision = await corrector.correct(request('明天上午十点在黄蒲区开会'));
  assert.equal(decision.needsConfirm, true);
  assert.equal(decision.correctedText, '明天上午十点在黄蒲区开会');
});

test('语义提议把热词改回原文时，保留规则层成果', async () => {
  // 回归：曾经这里直接判 no_change，把规则纠错一起丢了。
  const corrector = createCaptionCorrector({
    hotwords: ['复盘会'],
    propose: async () => ({ text: '明天开副盘会', confidence: 0.9 }),
  });
  const decision = await corrector.correct(request('明天开副盘会'));
  assert.equal(decision.correctedText, '明天开复盘会');
  assert.equal(decision.changed, true);
  assert.equal(decision.source, 'rules');
});

test('上下文按原文顺序传给语义层', async () => {
  let seen: readonly string[] | undefined;
  const corrector = createCaptionCorrector({
    propose: async input => {
      seen = input.context;
      return null;
    },
  });
  await corrector.correct(request('明天开复盘会', { context: ['第一句。', '第二句。'] }));
  assert.deepEqual(seen, ['第一句。', '第二句。']);
});

test('空文本直接返回，不调用语义层', async () => {
  let called = false;
  const corrector = createCaptionCorrector({
    propose: async () => { called = true; return null; },
  });
  const decision = await corrector.correct(request('   '));
  assert.equal(decision.changed, false);
  assert.equal(called, false);
});

test('按会议累计纠错诊断计数：规则、语义、拦截、超时、失败与改动', async () => {
  let mode: 'semantic' | 'reject' | 'timeout' | 'error' = 'semantic';
  const corrector = createCaptionCorrector({
    hotwords: ['复盘会'],
    timeoutMs: 20,
    propose: async () => {
      if (mode === 'semantic') return { text: '明天上午十点在黄浦区开会', confidence: 0.9 };
      if (mode === 'reject') return { text: '预算 1200 元', confidence: 0.9 };
      if (mode === 'timeout') return new Promise(() => { /* 永不返回 */ });
      throw new Error('网关 502');
    },
  });
  await corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-stats' }));
  mode = 'reject';
  await corrector.correct(request('预算 12000 元', { meetingId: 'm-stats' }));
  mode = 'timeout';
  await corrector.correct(request('明天开副盘会', { meetingId: 'm-stats' }));
  mode = 'error';
  await corrector.correct(request('明天上午十点开会', { meetingId: 'm-stats' }));
  const stats = corrector.stats('m-stats');
  assert.deepEqual(stats, {
    attempts: 4, rules: 1, semantic: 1, rejected: 1, timeout: 1, error: 1, dropped: 0, changed: 2,
    rejectedByReason: { protected_entity: 1 },
  });
  // 诊断按会议隔离，未出现过的会议返回全 0。
  assert.equal(corrector.stats('m-other').attempts, 0);
});

test('语义提议限制并发：超出的请求排队，按顺序补齐槽位', async () => {
  const gates: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  const corrector = createCaptionCorrector({
    maxConcurrentProposals: 1,
    propose: () => new Promise(resolve => {
      active += 1;
      peak = Math.max(peak, active);
      gates.push(() => {
        active -= 1;
        resolve({ text: '明天上午十点在黄浦区开会', confidence: 0.9 });
      });
    }),
  });
  const pending = [
    corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-queue' })),
    corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-queue' })),
    corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-queue' })),
  ];
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(gates.length, 1, '并发上限为 1 时只应发出第一个请求');
  gates[0]!();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(gates.length, 2);
  gates[1]!();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(gates.length, 3);
  gates[2]!();
  const decisions = await Promise.all(pending);
  assert.equal(peak, 1);
  assert.deepEqual(decisions.map(decision => decision.source), ['semantic', 'semantic', 'semantic']);
  assert.equal(corrector.stats('m-queue').semantic, 3);
});

test('等待队列过载时丢弃最旧提议并计入 dropped，不阻塞新句纠错', async () => {
  const gates: Array<() => void> = [];
  const corrector = createCaptionCorrector({
    maxConcurrentProposals: 1,
    maxQueuedProposals: 1,
    propose: () => new Promise(resolve => { gates.push(() => resolve({ text: '明天上午十点在黄浦区开会', confidence: 0.9 })); }),
  });
  const first = corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-drop' }));
  const second = corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-drop' }));
  const third = corrector.correct(request('明天上午十点在黄蒲区开会', { meetingId: 'm-drop' }));
  // 第三个请求入队时队列已满（上限 1），第二个应立刻以 dropped 结束并退回规则层。
  const dropped = await second;
  assert.equal(dropped.source, 'none', '被丢弃的语义提议退回规则层，不影响成稿');
  assert.equal(corrector.stats('m-drop').dropped, 1);
  gates[0]!();
  await new Promise(resolve => setTimeout(resolve, 10));
  gates[1]!();
  const [firstDecision, thirdDecision] = await Promise.all([first, third]);
  assert.equal(firstDecision.source, 'semantic');
  assert.equal(thirdDecision.source, 'semantic');
  assert.equal(corrector.stats('m-drop').semantic, 2);
});
