import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerEventRoutes, type EventRouteDependencies } from './event-routes.ts';
import { createEventStore } from './event-store.ts';
import { ReflectionError, type createEventReflectionService } from './event-reflection-service.ts';

function fixture(overrides: Partial<EventRouteDependencies> = {}, reflectionError = false) {
  const db = new DatabaseSync(':memory:');
  const meetingId = randomUUID();
  const store = createEventStore(db);
  const generateInputs: unknown[] = [];
  const service = {
    generate: async (input: unknown) => {
      generateInputs.push(input);
      if (reflectionError) throw new ReflectionError(502, 'REFLECTION_MODEL_FAILED', '模型暂时不可用');
      return {
        content: {
          insight: '我把增长看作复购结构问题。', mindset: '客户分层是资源分配。',
          practice: '高复购客户是否得到最好交付？', nextSteps: '下周梳理前二十位客户。',
          facts: ['复购率比新客转化率更能预测长期利润'],
        },
        source: { fromMs: 0, toMs: 0, segments: 3 },
      };
    },
    clusterQuestions: async (questions: Array<{ id: string; text: string; participantCount: number }>) => questions.length >= 2
      ? [{ title: '现金流', summary: '关注回款周期', questionIds: questions.slice(0, 2).map(q => q.id), participantCount: 7 }]
      : [],
  } as unknown as ReturnType<typeof createEventReflectionService>;
  const deps: EventRouteDependencies = {
    readMeeting: id => id === meetingId ? { topic: '企业家共学', speaker: '张伟', phase: 'running' } : null,
    readFinalized: () => ({
      segments: [
        { id: randomUUID(), startMs: 0, endMs: 1000, text: '我们过去把增长当成流量问题，真正决定利润的是老客户复购结构。' },
        { id: randomUUID(), startMs: 1000, endMs: 2000, text: '复购率比新客转化率更能预测长期利润。' },
      ],
      incomplete: false,
    }),
    frequentQuestions: () => ({ groups: [], hasMore: false, revision: 1 }),
    audienceQuestions: () => [],
    ...overrides,
  };
  const app = Fastify();
  registerEventRoutes(app, store, service, deps);
  return { app, db, meetingId, store, generateInputs };
}

test('大屏状态默认隐藏字幕，且包含高频问题', async () => {
  const { app, meetingId, db } = fixture({ frequentQuestions: () => ({
    groups: [{ text: '如何提升复购？', participantCount: 5, questionId: randomUUID() }], hasMore: false, revision: 1,
  }) });
  const response = await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.screen.showCaptions, false);
  assert.equal(body.frequent[0]?.participantCount, 5);
  await app.close();
  db.close();
});

test('环节新增与切换、大屏区域与字幕设置通过接口闭环', async () => {
  const { app, meetingId, db } = fixture();
  const created = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments`,
    payload: { title: '主题分享', speaker: '张伟' } });
  assert.equal(created.statusCode, 200);
  const segmentId = created.json().id as string;
  const activated = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${segmentId}/activate` });
  assert.equal(activated.statusCode, 200);
  assert.equal(activated.json().screen.activeSegmentId, segmentId);
  const screen = await app.inject({ method: 'PATCH', url: `/api/events/${meetingId}/screen`,
    payload: { area: 'summary', showCaptions: true } });
  assert.equal(screen.statusCode, 200);
  assert.equal(screen.json().area, 'summary');
  assert.equal(screen.json().showCaptions, true);
  await app.close();
  db.close();
});

test('共学感悟生成草稿后必须确认并发布才上屏', async () => {
  const { app, meetingId, db, generateInputs } = fixture();
  const generated = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/reflections/generate`, payload: {} });
  assert.equal(generated.statusCode, 200);
  const reflectionId = generated.json().id as string;
  assert.equal(generated.json().status, 'draft');
  // Fastify 的 request.signal 会在请求体读完后即触发；长耗时生成不能绑它，否则误判为用户取消。
  assert.equal('signal' in (generateInputs[0] as object), false);
  assert.equal((await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json().screen.featuredReflectionId, null);
  const confirmed = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/reflections/${reflectionId}/confirm`,
    payload: { publish: false } });
  assert.equal(confirmed.json().status, 'confirmed');
  const published = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/reflections/${reflectionId}/confirm`,
    payload: { publish: true } });
  assert.equal(published.json().status, 'published');
  assert.equal((await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json().screen.featuredReflectionId, reflectionId);
  await app.close();
  db.close();
});

test('模型失败时返回 502 且不写入草稿', async () => {
  const { app, meetingId, db } = fixture({}, true);
  const response = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/reflections/generate`, payload: {} });
  assert.equal(response.statusCode, 502);
  assert.equal(response.json().code, 'REFLECTION_MODEL_FAILED');
  assert.equal((await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json().reflections.length, 0);
  await app.close();
  db.close();
});

test('不存在的会议返回 404，评论与聚类可按接口闭环', async () => {
  const { app, meetingId, db } = fixture();
  const missing = await app.inject({ method: 'GET', url: `/api/events/${randomUUID()}/state` });
  assert.equal(missing.statusCode, 404);
  const comment = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/comments`,
    payload: { targetId: randomUUID(), text: '这个视角很启发', authorName: '王总' } });
  assert.equal(comment.statusCode, 200);
  const hidden = await app.inject({ method: 'PATCH', url: `/api/events/${meetingId}/comments/${comment.json().id}`,
    payload: { hidden: true } });
  assert.equal(hidden.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json().comments.length, 0);
  const cluster = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/reflections/cluster`, payload: {} });
  assert.equal(cluster.statusCode, 200);
  await app.close();
  db.close();
});

test('结束环节自动生成草稿但不自动上屏，且不会重复生成', async () => {
  const { app, meetingId, db, generateInputs } = fixture();
  const created = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments`,
    payload: { title: '主题分享', speaker: '张伟' } });
  const segmentId = created.json().id as string;
  await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${segmentId}/activate` });
  const finished = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/finish` });
  assert.equal(finished.statusCode, 200);
  assert.equal(finished.json().autoReflectionNotice.status, 'generated');
  assert.equal(generateInputs.length, 1);
  assert.equal((generateInputs[0] as { segmentTitle: string }).segmentTitle, '主题分享');
  const state = (await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json();
  assert.equal(state.reflections.length, 1);
  assert.equal(state.reflections[0].status, 'draft');
  assert.equal(state.screen.featuredReflectionId, null);
  const repeated = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/finish` });
  assert.equal(repeated.json().autoReflectionNotice.status, 'skipped');
  assert.equal(generateInputs.length, 1);
  await app.close();
  db.close();
});

test('切换环节为已结束的上一个环节生成草稿，关闭开关后跳过', async () => {
  const { app, meetingId, db, generateInputs } = fixture();
  const first = (await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments`, payload: { title: '开场' } })).json().id as string;
  const second = (await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments`, payload: { title: '分享' } })).json().id as string;
  await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${first}/activate` });
  const switched = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${second}/activate` });
  assert.equal(switched.json().autoReflectionNotice.status, 'generated');
  assert.equal((generateInputs[0] as { segmentTitle: string }).segmentTitle, '开场');
  await app.inject({ method: 'PATCH', url: `/api/events/${meetingId}/screen`, payload: { autoReflection: false } });
  const back = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${first}/activate` });
  assert.equal(back.json().autoReflectionNotice.status, 'skipped');
  assert.equal(generateInputs.length, 1);
  await app.close();
  db.close();
});

test('自动草稿生成失败不阻断环节结束，并如实回报失败原因', async () => {
  const { app, meetingId, db } = fixture({}, true);
  const segmentId = (await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments`,
    payload: { title: '主题分享' } })).json().id as string;
  await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/${segmentId}/activate` });
  const finished = await app.inject({ method: 'POST', url: `/api/events/${meetingId}/segments/finish` });
  assert.equal(finished.statusCode, 200);
  assert.equal(finished.json().autoReflectionNotice.status, 'failed');
  assert.match(finished.json().autoReflectionNotice.message, /模型暂时不可用/);
  assert.equal(finished.json().reflections.length, 0);
  assert.equal((await app.inject({ method: 'GET', url: `/api/events/${meetingId}/state` })).json()
    .autoReflectionNotice.status, 'failed');
  await app.close();
  db.close();
});
