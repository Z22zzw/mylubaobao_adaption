import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createQuestionnaireStore } from './questionnaire-store.ts';
import { registerQuestionnaireRoutes } from './questionnaire-routes.ts';
import { registerParticipantQuestionnaireRoutes } from './questionnaire-participant.ts';
import { createQuestionnaireDraftService } from './questionnaire-ai.ts';

const draft = {
  title: '课堂小问卷',
  description: '',
  questions: [
    { type: 'single', title: '最难的一步', required: true, options: ['配方', '画图像'] },
    { type: 'multi', title: '想再练什么', required: true, options: ['配方', '画图像'] },
    { type: 'scale', title: '掌握程度', required: true },
  ],
};

const validModelOutput = JSON.stringify({
  title: 'AI 问卷', description: '',
  questions: draft.questions,
});

async function fixture() {
  const db = new DatabaseSync(':memory:');
  const store = createQuestionnaireStore(db, { roster: () => [{ id: 's1', name: '张三', className: '一班' }] });
  const app = Fastify();
  const drafts = createQuestionnaireDraftService({
    stream: async function* () { yield validModelOutput; },
    available: () => true,
    model: 'qwen4-max',
  });
  registerQuestionnaireRoutes(app, store, drafts, { meetingExists: id => id === 'm1' });
  return { db, store, app };
}

test('管理端路由：发布/列表/结果/导出/撤回与错误码', async t => {
  const { app } = await fixture();
  t.after(() => app.close());

  const invalid = await app.inject({ method: 'POST', url: '/api/meetings/m1/questionnaires', payload: { title: '', questions: [] } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_REQUEST');
  assert.ok(Array.isArray(invalid.json().errors));

  const missingMeeting = await app.inject({ method: 'POST', url: '/api/meetings/nope/questionnaires', payload: draft });
  assert.equal(missingMeeting.statusCode, 404);
  assert.equal(missingMeeting.json().code, 'MEETING_NOT_FOUND');

  const created = await app.inject({ method: 'POST', url: '/api/meetings/m1/questionnaires', payload: { ...draft, source: 'ai', ai: { model: 'qwen4-max', promptVersion: 'questionnaire.draft.v1', topic: '二次函数' } } });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.questionnaires.length, 1);
  assert.equal(body.questionnaire.source, 'ai');
  const qid = body.questionnaire.id as string;

  const listed = await app.inject({ method: 'GET', url: '/api/meetings/m1/questionnaires' });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().questionnaires[0].id, qid);

  const results = await app.inject({ method: 'GET', url: `/api/questionnaires/${qid}/results` });
  assert.equal(results.statusCode, 200);
  assert.equal(results.json().total, 0);
  assert.equal(results.json().stats.length, 3);

  const exported = await app.inject({ method: 'GET', url: `/api/questionnaires/${qid}/export` });
  assert.equal(exported.statusCode, 200);
  assert.match(exported.headers['content-type'] as string, /spreadsheetml/);
  assert.match(exported.headers['content-disposition'] as string, /filename\*=UTF-8''/);
  assert.ok(/\.xlsx/.test(decodeURIComponent(String(exported.headers['content-disposition']))));
  assert.ok(exported.rawPayload.length > 500);

  const withdrawn = await app.inject({ method: 'DELETE', url: `/api/meetings/m1/questionnaires/${qid}` });
  assert.equal(withdrawn.statusCode, 200);
  assert.equal(withdrawn.json().questionnaires[0].status, 'withdrawn');
  const again = await app.inject({ method: 'DELETE', url: `/api/meetings/m1/questionnaires/${qid}` });
  assert.equal(again.statusCode, 404);
  assert.equal(again.json().code, 'QUESTIONNAIRE_NOT_FOUND');

  const missingResults = await app.inject({ method: 'GET', url: '/api/questionnaires/none/results' });
  assert.equal(missingResults.statusCode, 404);
});

test('管理端路由：AI 代写校验输入、未配置服务 503、成功返回草稿与元信息', async t => {
  const { store, app } = await fixture();
  t.after(() => app.close());

  const invalidBody = await app.inject({ method: 'POST', url: '/api/meetings/m1/questionnaires/draft', payload: { topic: '' } });
  assert.equal(invalidBody.statusCode, 400);
  assert.equal(invalidBody.json().code, 'INVALID_REQUEST');

  const ok = await app.inject({ method: 'POST', url: '/api/meetings/m1/questionnaires/draft', payload: { topic: '二次函数', note: '初三', count: 3, types: ['single', 'multi', 'scale'] } });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal(ok.json().draft.questions.length, 3);
  assert.equal(ok.json().meta.promptVersion, 'questionnaire.draft.v1');
  assert.equal(ok.json().meta.model, 'qwen4-max');

  const unavailableApp = Fastify();
  t.after(() => unavailableApp.close());
  registerQuestionnaireRoutes(unavailableApp, store, undefined, { meetingExists: id => id === 'm1' });
  const unavailable = await unavailableApp.inject({ method: 'POST', url: '/api/meetings/m1/questionnaires/draft', payload: { topic: '二次函数' } });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.json().code, 'QUESTIONNAIRE_AI_UNAVAILABLE');
});

test('手机端路由：课间 409、结束 410、未绑定 403、非法答案 400、成功 201、重复 409、撤回后 404', async t => {
  const { store } = await fixture();
  const app = Fastify();
  t.after(() => app.close());
  let phase: 'draft' | 'running' | 'paused' | 'ended' = 'running';
  let bound: string | null = 's1';
  registerParticipantQuestionnaireRoutes(app, {
    store, meetingId: () => 'm1', phase: () => phase,
    authenticate: () => ({ participantId: 'p1', studentId: bound, name: '张三', className: '一班' }),
  });

  const published = store.publish('m1', draft, { source: 'manual' }, 1_000);
  const questions = store.detailForParticipant('m1', published.id, 'p1')!.questions;
  const answers = [
    { questionId: questions[0]!.id, value: 0 },
    { questionId: questions[1]!.id, value: [0, 1] },
    { questionId: questions[2]!.id, value: 5 },
  ];

  const detail = await app.inject({ method: 'GET', url: `/api/participant/questionnaires/${published.id}` });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().submitted, false);
  assert.equal(detail.json().questions.length, 3);

  const missing = await app.inject({ method: 'GET', url: '/api/participant/questionnaires/none' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'QUESTIONNAIRE_NOT_FOUND');

  phase = 'paused';
  const paused = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers, durationMs: 1_000 } });
  assert.equal(paused.statusCode, 409);
  assert.equal(paused.json().code, 'INTERACTION_PAUSED');
  phase = 'ended';
  const ended = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers, durationMs: 1_000 } });
  assert.equal(ended.statusCode, 410);
  assert.equal(ended.json().code, 'INTERACTION_ENDED');
  phase = 'running';

  bound = null;
  const unbound = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers, durationMs: 1_000 } });
  assert.equal(unbound.statusCode, 403);
  assert.equal(unbound.json().code, 'CLASSWORK_UNBOUND');
  bound = 's1';

  const invalid = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers: [{ questionId: questions[0]!.id, value: 9 }], durationMs: 1_000 } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_ANSWERS');

  const created = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers, durationMs: 12_000, clientRequestId: 'x' } });
  assert.equal(created.statusCode, 201, created.body);
  assert.ok(created.json().id);
  assert.equal(created.json().submittedAt > 0, true);

  const duplicate = await app.inject({ method: 'POST', url: `/api/participant/questionnaires/${published.id}/responses`, payload: { answers, durationMs: 12_000 } });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().code, 'QUESTIONNAIRE_ALREADY_SUBMITTED');

  const after = await app.inject({ method: 'GET', url: `/api/participant/questionnaires/${published.id}` });
  assert.equal(after.json().submitted, true);
  assert.equal(after.json().answers.length, 3);

  store.withdraw('m1', published.id, 2_000);
  const gone = await app.inject({ method: 'GET', url: `/api/participant/questionnaires/${published.id}` });
  assert.equal(gone.statusCode, 404);
});
