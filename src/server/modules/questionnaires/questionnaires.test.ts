import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { validateQuestionnaireAnswers, validateQuestionnaireDraft } from '../../../contracts/questionnaires.ts';
import { createQuestionnaireStore, QuestionnaireError } from './questionnaire-store.ts';

const draft = {
  title: '二次函数的图像与性质',
  description: '初三数学课后小调查',
  questions: [
    { type: 'single', title: '最难的一步', required: true, options: ['配方', '画图像', '求顶点坐标'] },
    { type: 'multi', title: '还想再练的环节', required: true, options: ['配方', '画图像', '求顶点'] },
    { type: 'scale', title: '掌握程度', required: true, scaleMinLabel: '很不符合', scaleMaxLabel: '很符合' },
    { type: 'text', title: '想请老师再讲一遍的地方', required: false, maxLength: 120 },
  ],
};

function fixture() {
  const db = new DatabaseSync(':memory:');
  const roster = [
    { id: 's1', name: '张三', className: '初三 1 班' },
    { id: 's2', name: '李四', className: '初三 1 班' },
    { id: 's3', name: '王五', className: '初三 2 班' },
  ];
  const store = createQuestionnaireStore(db, { roster: () => roster });
  return { db, store, roster };
}

test('契约：草稿校验通过时归一化题型默认值并补齐题目 id', () => {
  const result = validateQuestionnaireDraft(draft);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.questions.length, 4);
  const scale = result.value.questions[2]!;
  assert.equal(scale.scaleMin, 1);
  assert.equal(scale.scaleMax, 5);
  assert.equal(scale.scaleMinLabel, '很不符合');
  assert.equal(result.value.questions[3]!.maxLength, 120);
  assert.ok(result.value.questions.every(question => typeof question.id === 'string' && question.id.length > 0));
});

test('契约：标题、题量、选项去重与上限、评分配置与简答字数逐项报错', () => {
  const emptyTitle = validateQuestionnaireDraft({ title: '  ', description: '', questions: [] });
  assert.equal(emptyTitle.ok, false);
  if (!emptyTitle.ok) assert.ok(emptyTitle.errors.some(error => error.path === 'title'));

  const dupOptions = validateQuestionnaireDraft({
    title: '题', description: '', questions: [{ type: 'single', title: '题干', options: ['A', 'A'] }],
  });
  assert.equal(dupOptions.ok, false);
  if (!dupOptions.ok) assert.ok(dupOptions.errors.some(error => error.path === 'questions.0.options'));

  const tooManyOptions = validateQuestionnaireDraft({
    title: '题', description: '', questions: [{ type: 'multi', title: '题干', options: ['1', '2', '3', '4', '5', '6', '7'] }],
  });
  assert.equal(tooManyOptions.ok, false);

  const badScale = validateQuestionnaireDraft({
    title: '题', description: '', questions: [{ type: 'scale', title: '题干', scaleMin: 1, scaleMax: 10 }],
  });
  assert.equal(badScale.ok, false);
  if (!badScale.ok) assert.ok(badScale.errors.some(error => error.path === 'questions.0.scale'));

  const badText = validateQuestionnaireDraft({
    title: '题', description: '', questions: [{ type: 'text', title: '题干', maxLength: 5 }],
  });
  assert.equal(badText.ok, false);
  if (!badText.ok) assert.ok(badText.errors.some(error => error.path === 'questions.0.maxLength'));

  const tooManyQuestions = validateQuestionnaireDraft({
    title: '题', description: '', questions: Array.from({ length: 13 }, (_, index) => ({
      type: 'text', title: `题 ${index + 1}`,
    })),
  });
  assert.equal(tooManyQuestions.ok, false);
});

test('契约：答案校验覆盖必答、下标越界、多选重复、评分范围与简答超长', () => {
  const validated = validateQuestionnaireDraft(draft);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  const questions = validated.value.questions;
  const [single, multi, scale, text] = questions;

  const ok = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 1 },
    { questionId: multi!.id, value: [0, 2] },
    { questionId: scale!.id, value: 4 },
    { questionId: text!.id, value: ' 还想听配方  ' },
  ]);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.value, [
      { questionId: single!.id, value: 1 },
      { questionId: multi!.id, value: [0, 2] },
      { questionId: scale!.id, value: 4 },
      { questionId: text!.id, value: '还想听配方' },
    ]);
  }

  const missingRequired = validateQuestionnaireAnswers(questions, [{ questionId: single!.id, value: 0 }]);
  assert.equal(missingRequired.ok, false);
  if (!missingRequired.ok) assert.ok(missingRequired.errors.some(error => error.message.includes('必答')));

  const outOfRange = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 5 },
    { questionId: multi!.id, value: [0, 2] },
    { questionId: scale!.id, value: 4 },
  ]);
  assert.equal(outOfRange.ok, false);

  const duplicateMulti = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 0 },
    { questionId: multi!.id, value: [1, 1] },
    { questionId: scale!.id, value: 4 },
  ]);
  assert.equal(duplicateMulti.ok, false);

  const badScale = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 0 },
    { questionId: multi!.id, value: [0] },
    { questionId: scale!.id, value: 6 },
  ]);
  assert.equal(badScale.ok, false);

  const longText = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 0 },
    { questionId: multi!.id, value: [0] },
    { questionId: scale!.id, value: 3 },
    { questionId: text!.id, value: '字'.repeat(121) },
  ]);
  assert.equal(longText.ok, false);

  const unknown = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 0 },
    { questionId: multi!.id, value: [0] },
    { questionId: scale!.id, value: 3 },
    { questionId: 'not-a-question', value: 1 },
  ]);
  assert.equal(unknown.ok, false);

  // 选答留空不报错，且不出现在归一化答案里。
  const optionalEmpty = validateQuestionnaireAnswers(questions, [
    { questionId: single!.id, value: 0 },
    { questionId: multi!.id, value: [0] },
    { questionId: scale!.id, value: 3 },
    { questionId: text!.id, value: '   ' },
  ]);
  assert.equal(optionalEmpty.ok, true);
  if (optionalEmpty.ok) assert.equal(optionalEmpty.value.length, 3);
});

test('存储：发布 → 列表/手机状态 → 提交 → 重复提交 409 → 撤回保留数据 → 结果聚合', () => {
  const { store } = fixture();
  const published = store.publish('m1', draft, { source: 'ai', aiMeta: { model: 'qwen4-max', promptVersion: 'v1', topic: '二次函数' } }, 1_000);
  assert.equal(published.status, 'published');
  assert.equal(published.source, 'ai');
  assert.equal(published.questionCount, 4);
  assert.equal(published.responseCount, 0);

  const list = store.list('m1');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, published.id);

  // 未绑定名单：有已发布问卷时下发 bound:false（手机显示绑定引导）；已绑定：看到已发布问卷。
  assert.deepEqual(store.participantState('m1', 'p1', null), { bound: false, items: [], submittedIds: [] });
  const state = store.participantState('m1', 'p1', 's1');
  assert.deepEqual(state, {
    bound: true,
    items: [{ id: published.id, title: draft.title, questionCount: 4, publishedAt: 1_000 }],
    submittedIds: [],
  });
  assert.ok(store.signature('m1').includes(`${published.id}:published:0`));

  const detail = store.detailForParticipant('m1', published.id, 'p1');
  assert.ok(detail);
  assert.equal(detail!.submitted, false);
  assert.equal(detail!.questions.length, 4);

  const questions = detail!.questions;
  const answers = [
    { questionId: questions[0]!.id, value: 0 },
    { questionId: questions[1]!.id, value: [0, 1] },
    { questionId: questions[2]!.id, value: 4 },
    { questionId: questions[3]!.id, value: '配方符号容易错' },
  ];
  store.submit('m1', published.id, { participantId: 'p1', studentId: 's1', name: '张三', className: '初三 1 班' }, answers, 62_000, 2_000);
  assert.deepEqual(store.participantState('m1', 'p1', 's1')!.submittedIds, [published.id]);

  // 第二人：只答必答题（简答留空）。
  store.submit('m1', published.id, { participantId: 'p2', studentId: 's2', name: '李四', className: '初三 1 班' }, [
    { questionId: questions[0]!.id, value: 0 },
    { questionId: questions[1]!.id, value: [0] },
    { questionId: questions[2]!.id, value: 5 },
  ], 30_000, 3_000);

  const duplicate = () => store.submit('m1', published.id, { participantId: 'p1', studentId: 's1', name: '张三', className: '初三 1 班' }, answers, 1_000, 4_000);
  assert.throws(duplicate, (error: QuestionnaireError) =>
    error.statusCode === 409 && error.code === 'QUESTIONNAIRE_ALREADY_SUBMITTED');

  const invalid = () => store.submit('m1', published.id, { participantId: 'p3', studentId: 's3', name: '王五', className: '初三 2 班' }, [], 1_000, 4_000);
  assert.throws(invalid, (error: QuestionnaireError) => error.statusCode === 400 && error.code === 'INVALID_ANSWERS');

  const results = store.results(published.id);
  assert.equal(results.total, 2);
  assert.equal(results.rosterTotal, 3);
  assert.equal(results.avgDurationMs, 46_000);
  const [singleStat, multiStat, scaleStat, textStat] = results.stats;
  assert.deepEqual(singleStat!.options!.map(option => option.count), [2, 0, 0]);
  assert.equal(singleStat!.options![0]!.percent, 100);
  assert.equal(singleStat!.answered, 2);
  assert.equal(singleStat!.unanswered, 0);
  assert.equal(multiStat!.answered, 2);
  assert.equal(multiStat!.averageSelected, 1.5);
  assert.deepEqual(multiStat!.options!.map(option => option.count), [2, 1, 0]);
  assert.equal(multiStat!.options![0]!.percent, 100);
  assert.equal(multiStat!.options![1]!.percent, 50);
  assert.equal(scaleStat!.average, 4.5);
  assert.deepEqual(scaleStat!.distribution!.map(bucket => bucket.value), [5, 4, 3, 2, 1]);
  assert.deepEqual(scaleStat!.distribution!.map(bucket => bucket.count), [1, 1, 0, 0, 0]);
  assert.equal(textStat!.answered, 1);
  assert.equal(textStat!.unanswered, 1);
  assert.equal(textStat!.answers![0]!.text, '配方符号容易错');
  assert.equal(textStat!.answers![0]!.name, '张三');
  assert.deepEqual(results.roster.submitted.map(row => row.name), ['李四', '张三']);
  assert.deepEqual(results.roster.missing.map(row => row.name), ['王五']);

  // 提交后只读回显：本人取题面附带答案。
  const submittedDetail = store.detailForParticipant('m1', published.id, 'p1');
  assert.equal(submittedDetail!.submitted, true);
  assert.equal(submittedDetail!.submittedAt, 2_000);
  assert.equal(submittedDetail!.answers!.length, 4);

  // 撤回：保留数据、手机端不再出现、结果仍可读、重复撤回 404。
  store.withdraw('m1', published.id, 5_000);
  const withdrawn = store.list('m1')[0]!;
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.withdrawnAt, 5_000);
  assert.equal(withdrawn.responseCount, 2);
  assert.deepEqual(store.participantState('m1', 'p1', 's1')!.items, []);
  assert.equal(store.detailForParticipant('m1', published.id, 'p1'), null);
  assert.equal(store.results(published.id).total, 2);
  assert.throws(() => store.withdraw('m1', published.id, 6_000), (error: QuestionnaireError) => error.statusCode === 404);
  assert.throws(
    () => store.submit('m1', published.id, { participantId: 'p3', studentId: 's3', name: '王五', className: '' }, [], 1_000, 7_000),
    (error: QuestionnaireError) => error.code === 'QUESTIONNAIRE_NOT_FOUND',
  );

  // 导出明细：一人一行，多选题用「；」拼接选项文案。
  const table = store.exportTable(published.id);
  assert.equal(table.rows.length, 2);
  const zhangRow = table.rows.find(row => row.name === '张三')!;
  assert.equal(zhangRow.values[questions[1]!.id] !== undefined, true);
  assert.equal(zhangRow.values[questions[3]!.id], '配方符号容易错');
});

test('存储：名单为空时未提交名单为空，已回收仍准确', () => {
  const db = new DatabaseSync(':memory:');
  const store = createQuestionnaireStore(db);
  const published = store.publish('m1', draft, { source: 'manual' }, 1_000);
  const results = store.results(published.id);
  assert.equal(results.total, 0);
  assert.equal(results.rosterTotal, 0);
  assert.deepEqual(results.roster.missing, []);
  assert.equal(results.stats[2]!.average, null);
});

test('存储：发布校验失败返回 400 与逐项错误；撤回后不能再被手机读取', () => {
  const { store } = fixture();
  assert.throws(
    () => store.publish('m1', { title: '', description: '', questions: [] }, { source: 'manual' }),
    (error: QuestionnaireError) => error.statusCode === 400 && error.code === 'INVALID_REQUEST' && (error.details?.length ?? 0) > 0,
  );
  const published = store.publish('m1', draft, { source: 'manual' }, 1_000);
  store.withdraw('m1', published.id, 2_000);
  assert.equal(store.detailForParticipant('m1', published.id, 'p1'), null);
});
