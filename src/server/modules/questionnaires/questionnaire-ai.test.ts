import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatModelError } from '../agent/local-chat-model.ts';
import { createQuestionnaireDraftService } from './questionnaire-ai.ts';
import { QuestionnaireError } from './questionnaire-store.ts';

const validOutput = JSON.stringify({
  title: '课堂小问卷',
  description: '了解掌握情况',
  questions: [
    { type: 'single', title: '第一题', required: true, options: ['A', 'B'] },
    { type: 'multi', title: '第二题', required: true, options: ['A', 'B'] },
    { type: 'scale', title: '第三题', required: true, scaleMin: 1, scaleMax: 5, scaleMinLabel: '低', scaleMaxLabel: '高' },
  ],
});
const request = { topic: '二次函数', note: '', count: 3, types: ['single', 'multi', 'scale'] as const };

function scripted(chunks: string[], options: { fail?: unknown; waitForAbort?: boolean } = {}) {
  return async function* (_messages: unknown, signal: AbortSignal): AsyncGenerator<string> {
    if (options.waitForAbort) {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new AbortError()), { once: true });
      });
    }
    if (options.fail) throw options.fail;
    for (const chunk of chunks) {
      if (signal.aborted) throw new AbortError();
      yield chunk;
    }
  };
}

class AbortError extends Error {
  readonly code = 'CHAT_MODEL_CANCELLED';
}

function service(overrides: Partial<Parameters<typeof createQuestionnaireDraftService>[0]> = {}) {
  return createQuestionnaireDraftService({
    stream: scripted([validOutput]),
    available: () => true,
    model: 'qwen4-max',
    ...overrides,
  });
}

test('代写成功：流式聚合、返回草稿与元信息、记录 ok 日志', async () => {
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const half = Math.floor(validOutput.length / 2);
  const drafts = service({
    stream: scripted([validOutput.slice(0, half), validOutput.slice(half)]),
    now: (() => { let time = 1_000; return () => (time += 500); })(),
    log: (event, detail) => logs.push({ event, detail }),
  });
  const result = await drafts.generate('m1', request as never);
  assert.equal(result.draft.questions.length, 3);
  assert.equal(result.meta.model, 'qwen4-max');
  assert.equal(result.meta.promptVersion, 'questionnaire.draft.v1');
  assert.equal(result.meta.latencyMs, 500);
  assert.equal(logs[0]!.event, 'questionnaire_ai');
  assert.equal(logs[0]!.detail.status, 'ok');
  assert.equal(logs[0]!.detail.questionCount, 3);
  assert.equal(drafts.activeCount(), 0);
});

test('未配置 Token Plan Key：直接 503，不发起模型调用', async () => {
  let called = false;
  const drafts = service({
    available: () => false,
    stream: async function* () { called = true; yield validOutput; },
  });
  await assert.rejects(drafts.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 503 && error.code === 'QUESTIONNAIRE_AI_UNAVAILABLE' && error.message.includes('Token Plan'));
  assert.equal(called, false);
});

test('同场在途单飞：第二个请求立即 409，第一个完成后占位释放', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const drafts = service({
    stream: async function* () {
      await gate;
      yield validOutput;
    },
  });
  const first = drafts.generate('m1', request as never);
  await assert.rejects(drafts.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 409 && error.code === 'QUESTIONNAIRE_AI_BUSY');
  assert.equal(drafts.activeCount(), 1);
  release();
  assert.equal((await first).draft.questions.length, 3);
  assert.equal(drafts.activeCount(), 0);
  // 其他会议互不影响。
  const other = service({ stream: scripted([validOutput]) });
  assert.equal((await other.generate('m2', request as never)).draft.questions.length, 3);
});

test('频控：每场 10 分钟最多 6 次，第 7 次 429；窗口滑动后恢复', async () => {
  let time = 0;
  const drafts = service({ now: () => time });
  for (let index = 0; index < 6; index += 1) {
    await drafts.generate('m1', request as never);
    time += 1_000;
  }
  await assert.rejects(drafts.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 429 && error.code === 'QUESTIONNAIRE_AI_RATE_LIMITED');
  // 另一场不受影响。
  await drafts.generate('m2', request as never);
  time += 10 * 60_000;
  assert.equal((await drafts.generate('m1', request as never)).draft.questions.length, 3);
});

test('模型输出不合格或上游失败：502 并给出可重试文案；超时映射为超时文案', async () => {
  const invalid = service({ stream: scripted(['这不是 JSON']) });
  await assert.rejects(invalid.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 502 && error.code === 'QUESTIONNAIRE_AI_INVALID' && error.message.includes('不完整'));

  const failed = service({ stream: scripted([], { fail: new ChatModelError(502, 'CHAT_MODEL_UNAVAILABLE', '上游错误') }) });
  await assert.rejects(failed.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 502 && error.code === 'QUESTIONNAIRE_AI_FAILED' && error.message.includes('暂时不可用'));

  const noKey = service({ stream: scripted([], { fail: new ChatModelError(400, 'CHAT_MODEL_CREDENTIAL', '未配置模型 Key。') }) });
  await assert.rejects(noKey.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 503 && error.code === 'QUESTIONNAIRE_AI_UNAVAILABLE');

  const stalled = createQuestionnaireDraftService({
    stream: scripted([], { waitForAbort: true }) as never,
    available: () => true,
    model: 'qwen4-max',
    timeoutMs: 10,
  });
  await assert.rejects(stalled.generate('m1', request as never), (error: QuestionnaireError) =>
    error.statusCode === 502 && error.code === 'QUESTIONNAIRE_AI_FAILED' && error.message.includes('超时'));
});

test('客户端取消：立即中止上游并返回 499，占位释放', async () => {
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const drafts = service({
    stream: scripted([], { waitForAbort: true }) as never,
    log: (event, detail) => logs.push({ event, detail }),
  });
  const controller = new AbortController();
  const pending = drafts.generate('m1', request as never, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: QuestionnaireError) => error.statusCode === 499 && error.code === 'QUESTIONNAIRE_AI_CANCELLED');
  assert.equal(drafts.activeCount(), 0);
  assert.equal(logs.some(entry => entry.detail.status === 'cancelled'), true);
});
