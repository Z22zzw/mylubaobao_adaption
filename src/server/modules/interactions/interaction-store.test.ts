import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingCommand, MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';

type Action<T = MeetingCommand> = T extends MeetingCommand ? Omit<T, 'requestId' | 'expectedRevision'> : never;

function open(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const questions = createInteractionStore(db, () => 2_000);
  const apply = (meeting: MeetingSnapshot, action: Action) => meetings.applyCommand(meeting.id, {
    ...action, expectedRevision: meeting.revision, requestId: randomUUID(),
  });
  return { db, meetings, questions, apply };
}

test('the participant snapshot contains only public metadata while the same meeting is active', t => {
  const { meetings, questions, apply } = open(t);
  const draft = meetings.getCurrent();
  // draft 阶段即可读取公开元数据，供配置期展示互动码。
  assert.deepEqual(questions.publicMeeting(draft.id), { id: draft.id, topic: '', speaker: '', phase: 'draft' });
  const edited = apply(draft, { action: 'update-metadata', topic: '局域网验收', speaker: '演讲人' });
  const running = apply(edited, { action: 'start' });
  const publicFields = { id: running.id, topic: '局域网验收', speaker: '演讲人' };
  assert.deepEqual(questions.publicMeeting(running.id), { ...publicFields, phase: 'running' });
  const paused = apply(running, { action: 'pause' });
  assert.deepEqual(questions.publicMeeting(running.id), { ...publicFields, phase: 'paused' });
  const ended = apply(paused, { action: 'end' });
  assert.throws(() => questions.publicMeeting(ended.id), { statusCode: 410 });
  assert.throws(() => questions.ownQuestions(ended.id, 'participant-one'), { statusCode: 410 });
  assert.throws(() => questions.submit(ended.id, 'participant-one', 'old-message', '旧入口'), { statusCode: 410 });
});

test('each participant sees their own questions, break accepts reflections but rejects questions until class resumes', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const first = questions.submit(running.id, 'participant-one', 'message-one', ' 第一行\n第二行 ');
  assert.deepEqual(first, { id: first.id, sequence: 1, text: ' 第一行\n第二行 ', createdAt: 2_000 });
  const second = questions.submit(running.id, 'participant-two', 'message-one', '另一个人的问题是什么？');
  assert.equal(second.sequence, 2);
  assert.deepEqual(questions.ownQuestions(running.id, 'participant-one'), [first]);
  assert.deepEqual(questions.ownQuestions(running.id, 'participant-two'), [second]);

  const paused = apply(running, { action: 'pause' });
  // 课间休息允许发心得感悟，但仍不接收提问：提问与同一编号重试都返回 409 课间提示，已提交内容仍可读取。
  assert.throws(() => questions.submit(paused.id, 'participant-one', 'message-two', '为什么课间不能提问？'),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  const reflection = questions.submit(paused.id, 'participant-one', 'message-three', '课间想到：留白也是设计');
  assert.equal(reflection.sequence, 3);
  assert.throws(() => questions.submit(paused.id, 'participant-two', 'message-one', second.text),
    { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.deepEqual(questions.ownQuestions(paused.id, 'participant-one'), [first, reflection]);
  const resumed = apply(paused, { action: 'resume' });
  const third = questions.submit(resumed.id, 'participant-one', 'message-four', '继续之后');
  assert.equal(third.sequence, 4);
  assert.deepEqual(questions.list(resumed.id, 1), { questions: [second, reflection, third], hasMore: false });
});

test('invalid original question text is rejected before it can consume a sequence', t => {
  const { meetings, questions, apply } = open(t);
  const meeting = apply(meetings.getCurrent(), { action: 'start' });
  for (const invalid of ['  \t\n', '包含\0控制字符', '字'.repeat(501), '\ud800']) {
    assert.throws(() => questions.submit(meeting.id, 'participant', 'message', invalid), { statusCode: 400 });
  }
  const valid = '字'.repeat(500);
  assert.equal(questions.submit(meeting.id, 'participant', 'message', valid).sequence, 1);
});

test('chronological pagination and cascade deletion are isolated to one meeting', t => {
  const { db, meetings, questions, apply } = open(t);
  const first = apply(meetings.getCurrent(), { action: 'start' });
  const submitted = Array.from({ length: 101 }, (_, index) =>
    questions.submit(first.id, 'participant', String(index), `问题 ${index + 1}`));
  const ended = apply(first, { action: 'end' });
  const second = apply(apply(ended, { action: 'exit' }), { action: 'start' });
  const secondQuestion = questions.submit(second.id, 'participant', '0', '新场问题');
  assert.equal(secondQuestion.sequence, 1);

  const reopened = createInteractionStore(db);
  assert.deepEqual(reopened.list(first.id), { questions: submitted.slice(0, 100), hasMore: true });
  assert.deepEqual(reopened.list(first.id, 100), { questions: submitted.slice(100), hasMore: false });
  assert.throws(() => reopened.ownQuestions(first.id, 'participant'), { statusCode: 410 });
  meetings.deleteArchive(first.id);
  assert.throws(() => reopened.list(first.id), { statusCode: 404 });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM interaction_questions').get()?.count, 1);
  assert.deepEqual(reopened.list(second.id).questions, [secondQuestion]);
});

test('frequent questions count distinct participants and sort ties by the first original submission', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const submit = (participant: string, text: string) => questions.submit(running.id, participant, randomUUID(), text);
  const first = submit('A', '\u3000 听众提问怎么做 \t\n');
  const second = submit('A', '另一条为什么不行');
  const third = submit('C', '最高频的是哪个');
  submit('A', '听众提问怎么做');
  submit('B', '\ufeff听众提问怎么做\u00a0');
  submit('B', '另一条为什么不行');
  submit('B', '最高频的是哪个');
  submit('A', '最高频的是哪个');
  submit('A', '单人重复怎么算');
  submit('A', ' 单人重复怎么算 ');
  submit('C', '听众  提问怎么做');
  submit('C', '听众提问怎么做？');

  assert.deepEqual(questions.frequentQuestions(running.id), { groups: [
    { text: '最高频的是哪个', firstSequence: third.sequence, participantCount: 3 },
    { text: '听众提问怎么做', firstSequence: first.sequence, participantCount: 2 },
    { text: '另一条为什么不行', firstSequence: second.sequence, participantCount: 2 },
  ], hasMore: false, revision: 12 });
});

test('frequent question sources retain each original and remain isolated through archive deletion', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const message = '可追溯的问题在哪';
  const first = questions.submit(running.id, 'participant-a', 'first', '\u3000' + message + '\n');
  assert.throws(() => questions.frequentSources(running.id, first.sequence), { statusCode: 404 });
  const duplicates = Array.from({ length: 99 }, (_, i) =>
    questions.submit(running.id, 'participant-a', String(i), message));
  const last = questions.submit(running.id, 'participant-b', 'first', message);
  assert.deepEqual(questions.frequentSources(running.id, first.sequence), { questions: [first, ...duplicates], hasMore: true });
  assert.deepEqual(questions.frequentSources(running.id, first.sequence, 100), { questions: [last], hasMore: false });
  assert.throws(() => questions.frequentSources(running.id, last.sequence), { statusCode: 404 });

  const ended = apply(running, { action: 'end' });
  const next = apply(apply(ended, { action: 'exit' }), { action: 'start' });
  questions.submit(next.id, 'participant-a', 'first', message);
  assert.deepEqual(questions.frequentQuestions(next.id), { groups: [], hasMore: false, revision: 1 });
  assert.throws(() => questions.frequentSources(next.id, first.sequence), { statusCode: 404 });
  assert.deepEqual(questions.frequentSources(ended.id, first.sequence, 100).questions, [last]);
  meetings.deleteArchive(ended.id);
  assert.throws(() => questions.frequentQuestions(ended.id), { statusCode: 404 });
  assert.throws(() => questions.frequentSources(ended.id, first.sequence), { statusCode: 404 });
});

test('默认展示全部提问与心得，提问按支持人数降序并标注人数', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  // 单人提问默认就上屏，不再需要先在控台点选；手机高频列表仍要求两人。
  const first = questions.submit(running.id, 'phone-a', 'm1', '如何提高互动？');
  const reflection = questions.submit(running.id, 'phone-a', 'm2', '今天学到很多');
  assert.deepEqual(questions.frequentDisplay(running.id), { text: '如何提高互动？（1 人）', revision: 2 });
  assert.deepEqual(questions.frequentQuestions(running.id), { groups: [], hasMore: false, revision: 2 });
  const second = questions.submit(running.id, 'phone-a', 'm3', '为什么第二部分很重要');
  assert.deepEqual(questions.frequentDisplay(running.id), {
    text: '如何提高互动？（1 人）\n为什么第二部分很重要（1 人）', revision: 3,
  });
  // 第二台手机提出相同问题：人数 2，按热度排前；同组取最早一条的 id。
  const duplicate = questions.submit(running.id, 'phone-b', 'm1', '如何提高互动？');
  assert.equal(duplicate.sequence, 4);
  assert.deepEqual(questions.frequentDisplay(running.id), {
    text: '如何提高互动？（2 人）\n为什么第二部分很重要（1 人）', revision: 4,
  });
  const display = questions.display(running.id);
  assert.equal(display.revision, 4);
  assert.deepEqual(display.questions.map(item => [item.id, item.text, item.participantCount, item.pinned]),
    [[first.id, '如何提高互动？', 2, false], [second.id, '为什么第二部分很重要', 1, false]]);
  assert.deepEqual(display.reflections.map(item => [item.id, item.text]), [[reflection.id, '今天学到很多']]);
});

test('默认大屏最多展示 8 组提问，置顶优先、隐藏移出，恢复后按原顺序展示', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  assert.equal(questions.frequentDisplay(running.id), undefined);
  for (let i = 1; i <= 10; i++) {
    questions.submit(running.id, 'participant-a', String(i), `问题 ${i}？`);
    questions.submit(running.id, 'participant-b', String(i), `问题 ${i}？`);
  }
  const display = questions.display(running.id);
  assert.equal(display.questions.length, 8, '默认展示前 8 组');
  assert.equal(display.questionTotal, 10, '头部计数用真实总数而不是截断后的 8');
  assert.deepEqual(display.questions.map(item => item.text), Array.from({ length: 8 }, (_, i) => `问题 ${i + 1}？`));
  assert.equal(display.revision, 20);
  const feed = questions.feed(running.id);
  const tenth = feed.questions.find(item => item.text === '问题 10？')!;
  const first = feed.questions.find(item => item.text === '问题 1？')!;
  assert.equal(tenth.onStage, false, '超出前 8 组标注未上屏');
  assert.equal(tenth.displayRank, undefined);
  assert.equal(first.displayRank, 1, '上屏条目带讲台位次');
  assert.notEqual(tenth.groupId, tenth.id, '同组最新一条的 groupId 指向最早一条');
  assert.equal(tenth.participantCount, 2);
  assert.equal(feed.questions.filter(item => item.groupId === tenth.groupId).length, 2, '同组两条消息共用一个分组 id');
  assert.equal(feed.questions.filter(item => item.groupId === first.groupId).length, 2, '同组两条消息共用一个分组 id');

  const pinned = questions.setDirector(running.id, { pinned: [tenth.groupId], hidden: [] });
  assert.deepEqual(pinned, { pinned: [tenth.groupId], hidden: [], revision: 21 });
  const afterPin = questions.display(running.id);
  assert.deepEqual(afterPin.questions.map(item => [item.text, item.pinned]),
    [['问题 10？', true], ...Array.from({ length: 7 }, (_, i) => [`问题 ${i + 1}？`, false])]);
  assert.ok(questions.feed(running.id).questions.filter(item => item.text === '问题 10？').every(item => item.onStage && item.displayRank === 1));
  assert.deepEqual(questions.frequentDisplay(running.id), {
    text: ['问题 10？（2 人）', ...Array.from({ length: 7 }, (_, i) => `问题 ${i + 1}？（2 人）`)].join('\n'),
    revision: 21,
  });

  const hidden = questions.setDirector(running.id, { pinned: [tenth.groupId], hidden: [first.groupId] });
  assert.equal(hidden.revision, 22);
  const afterHide = questions.display(running.id);
  assert.equal(afterHide.questions.some(item => item.text === '问题 1？'), false, '隐藏的分组不再展示');
  assert.equal(afterHide.questions.length, 8);
  assert.equal(afterHide.questions[0].text, '问题 10？');
  const hiddenFeed = questions.feed(running.id).questions.find(item => item.groupId === first.groupId)!;
  assert.equal(hiddenFeed.onStage, false, '隐藏项在控台标注未上屏');
  assert.equal(hiddenFeed.displayRank, undefined);

  const restored = questions.setDirector(running.id, { pinned: [], hidden: [] });
  assert.equal(restored.revision, 23);
  assert.deepEqual(questions.display(running.id).questions.map(item => item.text),
    Array.from({ length: 8 }, (_, i) => `问题 ${i + 1}？`));
});

test('question likes allow self-votes, dedupe supporters and bump the display revision only on real changes', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const asker = 'author';
  const shared = '为什么这是共同问题';
  const first = questions.submit(running.id, asker, '1', shared);
  const second = questions.submit(running.id, 'second', '1', shared);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 2 });

  // 置顶版本并入活动版本。
  const pinned = questions.setDirector(running.id, { pinned: [first.id], hidden: [] });
  assert.equal(pinned.revision, 3);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 3 });

  // 可以给自己的问题点赞：自己已计入支持者，人数不重复增加；点赞态如实返回、可取消。
  assert.deepEqual(questions.setVote(running.id, asker, first.id, true), { questionId: first.id, voted: true });
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 4 });
  assert.deepEqual(questions.votedQuestionIds(running.id, asker), [first.id]);
  assert.equal(questions.frequentQuestionsForParticipant(running.id, asker).groups[0]?.voted, true);
  // 重复自赞幂等，不重复触发 revision。
  questions.setVote(running.id, asker, first.id, true);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 4 });
  // 取消自赞：点赞态清空，人数仍为去重后的 2。
  assert.deepEqual(questions.setVote(running.id, asker, first.id, false), { questionId: first.id, voted: false });
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 5 });
  assert.deepEqual(questions.votedQuestionIds(running.id, asker), []);
  assert.equal(questions.frequentQuestionsForParticipant(running.id, asker).groups[0]?.voted, false);

  // 已提问者再点赞其它同组问题，支持者仍按人去重。
  questions.setVote(running.id, asker, second.id, true);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 6 });

  // 新参与者点赞：人数 +1，revision 变化触发大屏刷新。
  questions.setVote(running.id, 'supporter', first.id, true);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（3 人）`, revision: 7 });
  // 重复点赞幂等，不重复计票。
  questions.setVote(running.id, 'supporter', first.id, true);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（3 人）`, revision: 7 });
  assert.deepEqual(questions.votedQuestionIds(running.id, 'supporter'), [first.id]);

  // 取消点赞恢复人数。
  questions.setVote(running.id, 'supporter', first.id, false);
  assert.deepEqual(questions.frequentDisplay(running.id), { text: `${shared}（2 人）`, revision: 8 });

  const phone = questions.frequentQuestionsForParticipant(running.id, 'supporter');
  assert.deepEqual(phone.groups[0], { text: shared, firstSequence: first.sequence, participantCount: 2,
    questionId: first.id, voted: false });
  questions.setVote(running.id, 'supporter', first.id, true);
  assert.equal(questions.frequentQuestionsForParticipant(running.id, 'supporter').groups[0].voted, true);

  // 隐藏后大屏为空，恢复全部后回到默认展示。
  questions.setDirector(running.id, { pinned: [], hidden: [first.id] });
  assert.equal(questions.frequentDisplay(running.id), undefined);
  assert.deepEqual(questions.display(running.id).questions, []);
  questions.setDirector(running.id, { pinned: [], hidden: [] });
  assert.deepEqual(questions.frequentDisplay(running.id)?.text, `${shared}（3 人）`);
});

test('reflection likes count votes, rank hot reflections and never pollute the question ranking', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const good = questions.submit(running.id, 'writer-a', '1', '今天学到了先听后说的方法，很有收获');
  const also = questions.submit(running.id, 'writer-b', '2', '小组讨论让我理解了课堂节奏的重要');
  questions.submit(running.id, 'writer-c', '3', '为什么这个方法有效？');

  const before = questions.liveFeed(running.id, 'viewer').items.find(item => item.id === good.id);
  assert.equal(before?.participantCount, 0);
  assert.equal(before?.voted, false);

  questions.setVote(running.id, 'viewer', good.id, true);
  questions.setVote(running.id, 'other', good.id, true);
  questions.setVote(running.id, 'viewer', also.id, true);

  // 心得点赞按实际点赞人数计（不含默认支持），本人也可以给自己的心得点赞。
  const after = questions.liveFeed(running.id, 'viewer').items.find(item => item.id === good.id);
  assert.equal(after?.participantCount, 2);
  assert.equal(after?.voted, true);
  assert.equal(questions.display(running.id).reflections.find(item => item.id === good.id)?.participantCount, 2);

  // 热门心得按点赞人数降序、同票先发在前；问题榜只含提问，不受心得投票影响。
  const hot = questions.frequentReflectionsForParticipant(running.id, 'viewer');
  assert.deepEqual(hot.items.map(item => item.id), [good.id, also.id]);
  assert.equal(hot.items[0].voted, true);
  assert.equal(hot.items[0].participantCount, 2);
  assert.equal(hot.hasMore, false);
  assert.deepEqual(questions.frequentQuestionsForParticipant(running.id, 'viewer').groups.map(group => group.text), ['为什么这个方法有效？']);
  // 隐藏的心得不进入热门心得。
  questions.setDirector(running.id, { pinned: [], hidden: [also.id] });
  assert.deepEqual(questions.frequentReflectionsForParticipant(running.id, 'viewer').items.map(item => item.id), [good.id]);
  questions.setDirector(running.id, { pinned: [], hidden: [] });
  // 心得获赞计入互动分：发言 1 分 + 他人点赞 2 分。
  assert.equal(questions.interactionActivity(running.id).scores.get('writer-a'), 3);
  assert.equal(questions.interactionActivity(running.id).scores.get('writer-b'), 2);
  // 取消点赞后热门心得清空。
  questions.setVote(running.id, 'viewer', good.id, false);
  questions.setVote(running.id, 'other', good.id, false);
  questions.setVote(running.id, 'viewer', also.id, false);
  assert.deepEqual(questions.frequentReflectionsForParticipant(running.id, 'viewer').items, []);
});

test('submittedCount dedupes students across learner and classwork tables and tolerates missing tables', t => {
  const { db, meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  assert.equal(questions.submittedCount(running.id), 0, '无作业表时计数为 0，不因缺表报错');

  db.exec(`CREATE TABLE learner_submissions (
    student_id TEXT NOT NULL, meeting_id TEXT NOT NULL, PRIMARY KEY (student_id, meeting_id)
  ) STRICT`);
  db.exec(`CREATE TABLE participant_assignment_submissions (
    meeting_id TEXT NOT NULL, student_id TEXT NOT NULL, client_submission_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL, PRIMARY KEY (meeting_id, student_id, client_submission_id)
  ) STRICT`);
  // 学生 A 同时交了学习生与随堂作业，学生 B 只交随堂；去重后为 2 人。
  db.prepare('INSERT INTO learner_submissions (student_id, meeting_id) VALUES (?, ?)').run('A', running.id);
  db.prepare('INSERT INTO participant_assignment_submissions (meeting_id, student_id, client_submission_id, assignment_id) VALUES (?, ?, ?, ?)')
    .run(running.id, 'A', 'c1', 'as1');
  db.prepare('INSERT INTO participant_assignment_submissions (meeting_id, student_id, client_submission_id, assignment_id) VALUES (?, ?, ?, ?)')
    .run(running.id, 'B', 'c1', 'as1');
  // 其它会议的提交不计入。
  db.prepare('INSERT INTO learner_submissions (student_id, meeting_id) VALUES (?, ?)').run('C', 'other-meeting');
  assert.equal(questions.submittedCount(running.id), 2);
});

test('submit stores an author-name snapshot only when a nickname is present', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const named = questions.submit(running.id, 'p1', randomUUID(), '带昵称的提问', undefined, '  张三  ');
  assert.equal(named.authorName, '张三');
  const anonymous = questions.submit(running.id, 'p2', randomUUID(), '匿名提问');
  assert.equal('authorName' in anonymous, false, '未填昵称时不含 authorName 字段');
  const listed = questions.list(running.id).questions;
  assert.equal(listed.find(q => q.id === named.id)?.authorName, '张三');
  assert.equal('authorName' in (listed.find(q => q.id === anonymous.id) ?? {}), false);
});

test('展示文本压成单行且不改写原文；问候归心得，原文完整入库', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const longText = '老师好，我想请教一下，关于咱们这次互动环节的设计，能不能增加一些让同学们更有参与感的方式呢？';
  questions.submit(running.id, 'p1', 'm1', '老师好');
  questions.submit(running.id, 'p2', 'm2', longText);
  questions.submit(running.id, 'p3', 'm3', '如何提高互动？');
  const display = questions.display(running.id);
  // 问候按心得归类，不进入提问展示；问题按先后顺序默认全部展示。
  assert.deepEqual(display.questions.map(item => item.text), [longText, '如何提高互动？']);
  assert.deepEqual(display.reflections.map(item => item.text), ['老师好']);
  assert.deepEqual(questions.frequentDisplay(running.id), {
    text: `${longText}（1 人）\n如何提高互动？（1 人）`, revision: 3,
  });

  // 意图路由：问候不进高频区（含手机高频列表），但原文完整入库，我的提问与档案库零改写。
  const phone = questions.frequentQuestionsForParticipant(running.id, 'p4');
  assert.equal(phone.groups.some(group => group.text === '老师好'), false, '问候不进手机高频列表');
  assert.deepEqual(phone.groups.map(group => group.text).sort(), ['如何提高互动？', longText].sort());
  assert.deepEqual(questions.ownQuestions(running.id, 'p2').map(question => question.text), [longText]);
  assert.equal(questions.archiveQuestions(running.id).some(question => question.text === '老师好'), true, '问候原文仍完整存档');
  assert.equal(questions.archiveQuestions(running.id).some(question => question.text === longText), true);
});

test('意图路由：问题进入提问队列，问候与感想进入心得队列，心得可置顶与隐藏', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  // 问候（纯打招呼）与感想陈述：不是问题
  questions.submit(running.id, 'p1', 'g1', '老师好');
  const reflection = questions.submit(running.id, 'p2', 'g2', '今天学到了很多，收获很大');
  const praise = questions.submit(running.id, 'p3', 'g3', '这节课讲得很好');
  // 真问题：一个 3 人支持，一个 1 人
  questions.submit(running.id, 'p1', 'q1', '如何提高课堂互动？');
  questions.submit(running.id, 'p2', 'q1x', '如何提高课堂互动？');
  questions.submit(running.id, 'p3', 'q1y', '如何提高课堂互动？');
  questions.submit(running.id, 'p4', 'q2', '考核方式是什么？');

  const feed = questions.feed(running.id);
  assert.deepEqual(feed.questions.map(question => question.text), ['考核方式是什么？', '如何提高课堂互动？', '如何提高课堂互动？', '如何提高课堂互动？']);
  assert.deepEqual(feed.reflections.map(item => item.text), ['这节课讲得很好', '今天学到了很多，收获很大', '老师好']);
  assert.deepEqual(feed.pinned, []);
  assert.deepEqual(feed.hidden, []);
  const shared = feed.questions.find(question => question.text === '如何提高课堂互动？')!;
  const talk = feed.questions.find(question => question.text === '考核方式是什么？')!;
  assert.equal(shared.participantCount, 3);
  assert.equal(talk.participantCount, 1);
  assert.equal(feed.questions.filter(item => item.groupId === shared.groupId).length, 3, '同文本提问同组');
  assert.equal(feed.reflections.find(item => item.id === reflection.id)?.groupId, reflection.id);

  // 默认展示：提问按人数、心得按时间先后。
  const initial = questions.display(running.id);
  assert.deepEqual(initial.questions.map(item => [item.text, item.participantCount]),
    [['如何提高课堂互动？', 3], ['考核方式是什么？', 1]]);
  assert.deepEqual(initial.reflections.map(item => item.text), ['老师好', '今天学到了很多，收获很大', '这节课讲得很好']);

  // 置顶一条心得 → 排在心得最前；隐藏一条提问分组与一条心得 → 双双移出。
  const directed = questions.setDirector(running.id, { pinned: [reflection.id], hidden: [shared.groupId, praise.id] });
  assert.equal(directed.revision, 8);
  const display = questions.display(running.id);
  assert.deepEqual(display.questions.map(item => item.text), ['考核方式是什么？']);
  assert.deepEqual(display.reflections.map(item => [item.text, item.pinned]),
    [['今天学到了很多，收获很大', true], ['老师好', false]]);

  const phone = questions.frequentQuestionsForParticipant(running.id, 'watch');
  assert.deepEqual(phone.groups.map(group => group.text), ['如何提高课堂互动？', '考核方式是什么？'], '控台隐藏不影响手机高频列表');
  assert.deepEqual(questions.frequentQuestions(running.id).groups.map(group => group.text), ['如何提高课堂互动？'], '手机高频列表仍要求至少两人');

  // 旧心得流接口保留：全量非违规原文，附提问/心得分类（kind），供结束页作业卡片按真实分类统计。
  const stream = questions.reflectionStream(running.id);
  const reflections = stream.map(item => item.text);
  for (const text of ['老师好', '今天学到了很多，收获很大', '这节课讲得很好']) {
    assert.equal(reflections.includes(text), true, `应保留在心得流：${text}`);
  }
  assert.equal(reflections.length, 7, '心得流含全部 7 条原文');
  const kindByText = new Map(stream.map(item => [item.text, item.kind]));
  assert.equal(kindByText.get('如何提高课堂互动？'), 'question');
  assert.equal(kindByText.get('考核方式是什么？'), 'question');
  assert.equal(kindByText.get('今天学到了很多，收获很大'), 'reflection');
});

test('置顶与隐藏清单校验与持久化：去重、未知内容拒绝、结束后只读', t => {
  const { db, meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const question = questions.submit(running.id, 'p1', '1', '如何提高互动？');
  const reflection = questions.submit(running.id, 'p2', '2', '今天学到很多');
  const saved = questions.setDirector(running.id, { pinned: [question.id, question.id], hidden: [reflection.id] });
  assert.deepEqual(saved, { pinned: [question.id], hidden: [reflection.id], revision: 3 });
  assert.equal(questions.setDirector(running.id, { pinned: [question.id], hidden: [reflection.id] }).revision, 3, '清单未变化不递增版本');
  assert.throws(() => questions.setDirector(running.id, { pinned: ['not-a-uuid'], hidden: [] }), { statusCode: 400 });
  assert.throws(() => questions.setDirector(running.id, { pinned: [randomUUID()], hidden: [] }), { statusCode: 404 });
  assert.throws(() => questions.setDirector(running.id, { pinned: [question.id], hidden: [question.id] }), { statusCode: 400 });
  assert.throws(() => questions.setDirector(running.id, { pinned: Array.from({ length: 101 }, () => question.id), hidden: [] }), { statusCode: 400 });
  const ended = apply(running, { action: 'end' });
  assert.throws(() => questions.setDirector(ended.id, { pinned: [], hidden: [] }), { statusCode: 410 });
  assert.deepEqual(questions.director(ended.id), { pinned: [question.id], hidden: [reflection.id], revision: 1 });
  assert.deepEqual(questions.display(ended.id).questions.map(item => [item.text, item.pinned]), [['如何提高互动？', true]]);
  assert.deepEqual(questions.display(ended.id).reflections, []);
  // 重新打开 store（模拟重启）：置顶/隐藏清单与版本保持。
  const reopened = createInteractionStore(db, () => 3_000);
  assert.deepEqual(reopened.director(ended.id), questions.director(ended.id));
  assert.deepEqual(reopened.display(ended.id), questions.display(ended.id));
});

test('多行内容展示压成单行，提问最多展示八条', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const multi = questions.submit(running.id, 'p1', 'multi', '第一行\n第二行怎么办？');
  assert.equal(questions.display(running.id).questions[0].text, '第一行 第二行怎么办？', '展示文本收整为单行');
  assert.equal(questions.list(running.id).questions[0].text, '第一行\n第二行怎么办？', '原记录不改写');
  assert.equal(questions.feed(running.id).questions[0].text, '第一行\n第二行怎么办？', '控台仍看原文');
  assert.equal(questions.frequentDisplay(running.id)?.text, '第一行 第二行怎么办？（1 人）');
  for (let index = 0; index < 10; index++) questions.submit(running.id, 'p2', String(index), `问题 ${index + 1}？`);
  assert.equal(questions.display(running.id).questions.length, 8, '大屏展示最多八组提问');
  assert.equal(questions.frequentDisplay(running.id)?.text.split('\n').length, 8, '整卡展示文本最多八行');
  assert.equal(multi.sequence, 1);
});

test('提问头像快照随署名一起落库，并在实时流、展示与高频问题中带出', (t) => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const named = questions.submit(running.id, 'p1', randomUUID(), '带头像的提问怎么办？', undefined, '张三', 'student-3');
  assert.equal(named.authorAvatar, 'student-3');
  const anonymous = questions.submit(running.id, 'p2', randomUUID(), '没有署名的提问', undefined, '', 'student-4');
  assert.equal('authorName' in anonymous, false, '没有署名时不落姓名快照');
  assert.equal(anonymous.authorAvatar, 'student-4', '头像快照与署名独立：未填姓名仍可按参与者 id 稳定展示');
  const invalid = questions.submit(running.id, 'p3', randomUUID(), '非法头像的提问', undefined, '李四', 'student-9' as never);
  assert.equal('authorAvatar' in invalid, false, '非法头像资源不落库');

  const listed = questions.list(running.id).questions;
  assert.equal(listed.find(item => item.id === named.id)?.authorAvatar, 'student-3');
  assert.equal(listed.find(item => item.id === anonymous.id)?.authorAvatar, 'student-4');

  const live = questions.liveFeed(running.id, 'viewer');
  assert.equal(live.items.find(item => item.id === named.id)?.authorAvatar, 'student-3');
  const display = questions.display(running.id);
  assert.equal(display.questions.find(item => item.id === named.id)?.authorAvatar, 'student-3');
  const frequent = questions.frequentQuestionsForParticipant(running.id, 'viewer');
  const group = frequent.groups.find(item => item.text === '带头像的提问怎么办？');
  assert.equal(group?.authorAvatar, 'student-3');
});

test('老库没有 author_avatar 列时迁移补列，旧提问保持无头像且可正常读取', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  db.exec(`CREATE TABLE interaction_questions (
    meeting_id TEXT NOT NULL, sequence INTEGER NOT NULL, id TEXT NOT NULL PRIMARY KEY,
    participant_id TEXT NOT NULL, client_message_id TEXT NOT NULL, text TEXT NOT NULL,
    created_at INTEGER NOT NULL, author_name TEXT
  )`);
  const store = createInteractionStore(db, () => 2_000);
  const columns = db.prepare('PRAGMA table_info(interaction_questions)').all() as Array<{ name: string }>;
  assert.ok(columns.some(column => column.name === 'author_avatar'));
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  db.prepare(`INSERT INTO interaction_questions
    (meeting_id, sequence, id, participant_id, client_message_id, text, created_at, author_name, author_avatar)
    VALUES (?, 1, ?, 'old-participant', 'old-client', '旧数据提问', 1500, '旧同学', NULL)`)
    .run(running.id, randomUUID());
  const listed = store.list(running.id).questions;
  assert.equal(listed[0].authorName, '旧同学');
  assert.equal('authorAvatar' in listed[0], false);
  // 再次创建 store 不重复 ALTER。
  createInteractionStore(db, () => 2_000);
});

test('鲁宝宝主动发文落库：幂等唯一约束、botMessages 合并排序且 allowedQuestionIds 只过滤回复', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  let at = 2_000;
  const store = createInteractionStore(db, () => at);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  const first = store.submit(running.id, 'p-one', 'm-1', '为什么先通分？', undefined, '张三');
  const second = store.submit(running.id, 'p-two', 'm-2', '什么是约分？', undefined, '李四');
  store.saveBotReply({ meetingId: running.id, questionId: first.id, questionSequence: first.sequence,
    authorName: '鲁宝宝', text: '@张三 因为分母不同。', status: 'done' });
  store.saveBotReply({ meetingId: running.id, questionId: second.id, questionSequence: second.sequence,
    authorName: '鲁宝宝', text: '@李四 分子分母同除公因数。', status: 'done' });
  at = 2_500;
  store.saveBotSummary({ meetingId: running.id, authorName: '鲁宝宝', text: '这一节讲分数的基本性质。', fromMs: 0, toMs: 4_000 });
  const shareEvidence = [{ quote: '异分母分数相加要先通分', startMs: 1_000, endMs: 2_000, segmentIds: ['seg-1'] }];
  const shareInput = {
    meetingId: running.id, kind: 'share' as const, authorName: '鲁宝宝',
    text: '老师刚讲的通分，我理解是把分数单位变成一样。', evidence: shareEvidence,
    coveredFromMs: 0, coveredToMs: 4_000,
  };
  at = 3_000;
  const revisionBefore = store.display(running.id).revision;
  assert.equal(store.saveBotPost(shareInput), true);
  assert.equal(store.saveBotPost({ ...shareInput, id: randomUUID() }), false, '同场同类型同覆盖终点唯一，重复写入静默忽略');
  assert.equal(store.display(running.id).revision, revisionBefore + 1, '主动发文计入展示 revision');
  at = 3_500;
  assert.equal(store.saveBotPost({
    ...shareInput, kind: 'question', text: '为什么一定要用最小公倍数？',
    evidence: [{ quote: '找最小公倍数', startMs: 5_000, endMs: 6_000, segmentIds: ['seg-2'] }],
    coveredFromMs: 4_000, coveredToMs: 6_000,
  }), true);

  const posts = store.readBotPosts(running.id);
  assert.deepEqual(posts.map(post => [post.kind, post.text, post.evidence[0]?.quote]), [
    ['share', shareInput.text, '异分母分数相加要先通分'],
    ['question', '为什么一定要用最小公倍数？', '找最小公倍数'],
  ]);
  assert.equal(posts[0]?.coveredFromMs, 0);
  assert.equal(posts[0]?.coveredToMs, 4_000);
  assert.equal(store.botPostCounts(running.id).total, 2);
  assert.equal(store.botPostCounts(running.id).share, 1);
  assert.equal(store.botPostCounts(running.id).question, 1);
  assert.equal(store.botPostsCoveredUntil(running.id), 6_000);
  assert.deepEqual([...store.usedBotPostEvidence(running.id)].sort(), ['seg-1', 'seg-2']);
  assert.deepEqual(store.recentBotPosts(running.id, 1).map(post => post.kind), ['question'], '最近的主动发文在前');

  const display = store.display(running.id);
  assert.deepEqual(display.botMessages.map(message => [message.id.startsWith('post:') ? 'post' : message.kind, message.kind]), [
    ['reply', 'reply'], ['reply', 'reply'], ['summary', 'summary'], ['post', 'share'], ['post', 'question'],
  ]);
  const shareMessage = display.botMessages.find(message => message.kind === 'share');
  assert.equal(shareMessage?.id, `post:${posts[0]!.id}`);
  assert.equal(shareMessage?.createdAt, 3_000);
  assert.equal(shareMessage?.atMs, 1_000, '主动发文带出首条原文依据的时间点');
  assert.equal(shareMessage?.authorName, '鲁宝宝');
  assert.equal(store.liveFeed(running.id, 'p-one').botMessages.some(message => message.kind === 'question' && message.atMs === 5_000), true);

  // 隐藏第一组提问后：该提问的回复被 allowedQuestionIds 过滤，主动发文不受影响。
  store.setDirector(running.id, { pinned: [], hidden: [first.id] });
  const filtered = store.display(running.id);
  assert.equal(filtered.botMessages.some(message => message.kind === 'reply' && message.questionId === first.id), false);
  assert.equal(filtered.botMessages.some(message => message.kind === 'reply' && message.questionId === second.id), true);
  assert.equal(filtered.botMessages.filter(message => message.id.startsWith('post:')).length, 2, '主动发文不属于任何提问的回复');

  const activity = store.recentBotActivity(running.id, 10);
  assert.deepEqual(activity.map(item => item.kind).sort(), ['question', 'reply', 'reply', 'share', 'summary'].sort());
  assert.equal(activity.find(item => item.kind === 'share')?.status, 'done');
  assert.equal(activity.find(item => item.kind === 'question')?.text, '为什么一定要用最小公倍数？');
});

test('鲁宝宝主动提出的问题进入高频问题、大屏展示与控台列表，并支持置顶 / 隐藏', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  const student = store.submit(running.id, 'p-one', 'm-1', '为什么先通分？', undefined, '张三');
  assert.equal(store.saveBotPost({
    meetingId: running.id, kind: 'question', authorName: '鲁宝宝', text: '为什么一定要用最小公倍数？',
    evidence: [{ quote: '找最小公倍数', startMs: 0, endMs: 1_000, segmentIds: ['seg-1'] }],
    coveredFromMs: 0, coveredToMs: 1_000,
  }), true);
  assert.equal(store.saveBotPost({
    meetingId: running.id, kind: 'share', authorName: '鲁宝宝', text: '通分是把分数单位变一样。',
    evidence: [{ quote: '分数单位', startMs: 1_000, endMs: 2_000, segmentIds: ['seg-2'] }],
    coveredFromMs: 1_000, coveredToMs: 2_000,
  }), true);
  const [botQuestion, botShare] = store.readBotPosts(running.id);
  assert.equal(botQuestion?.kind, 'question');

  // 大屏展示：鲁宝宝提问与学生提问同榜（带 bot 标记、1 人关注），默认排在学生提问之后；观点分享不冒充提问。
  const shown = store.display(running.id);
  assert.deepEqual(shown.questions.map(item => [item.id, item.text, item.bot ?? false, item.participantCount, item.pinned]), [
    [student.id, '为什么先通分？', false, 1, false],
    [botQuestion!.id, '为什么一定要用最小公倍数？', true, 1, false],
  ]);
  assert.equal(shown.questions[1]?.authorName, '鲁宝宝');
  assert.equal(shown.questions.some(item => item.text === '通分是把分数单位变一样。'), false);
  assert.equal((shown.streamBotMessages ?? []).some(item => item.id === `post:${botQuestion!.id}` && item.kind === 'question'), true);
  assert.equal((shown.streamBotMessages ?? []).some(item => item.id === `post:${botShare!.id}` && item.kind === 'share'), true);

  // 大屏高频展示文本（动态内容）包含鲁宝宝提问。
  assert.equal(store.frequentDisplay(running.id)?.text,
    '为什么先通分？（1 人）\n为什么一定要用最小公倍数？（1 人）');

  // 手机端高频问题包含鲁宝宝提问：署名鲁宝宝、不提供点赞（无学生提问行 id）。
  const mobile = store.frequentQuestionsForParticipant(running.id, 'p-one');
  assert.deepEqual(mobile.groups.map(group => [
    group.text, group.authorName, group.voted, group.bot ?? false, group.questionId === undefined,
  ]), [
    ['为什么先通分？', '张三', false, false, false],
    ['为什么一定要用最小公倍数？', '鲁宝宝', false, true, true],
  ]);

  // 控台提问列表包含鲁宝宝提问：groupId 为主动发文 id，可像学生提问一样操作。
  const feed = store.feed(running.id);
  const feedBot = feed.questions.find(item => item.bot);
  assert.equal(feedBot?.groupId, botQuestion!.id);
  assert.equal(feedBot?.id, `post:${botQuestion!.id}`);
  assert.equal(feedBot?.authorName, '鲁宝宝');

  // 控台置顶鲁宝宝提问：大屏榜单、大屏高频文本、聊天流与手机端同步前置并标记置顶。
  const pinned = store.setDirector(running.id, { pinned: [botQuestion!.id], hidden: [] });
  assert.deepEqual(pinned.pinned, [botQuestion!.id]);
  const pinnedShown = store.display(running.id);
  assert.equal(pinnedShown.questions[0]?.id, botQuestion!.id);
  assert.equal(pinnedShown.questions[0]?.pinned, true);
  assert.equal((pinnedShown.streamBotMessages ?? []).some(item => item.id === `post:${botQuestion!.id}` && item.pinned === true), true);
  assert.equal(store.frequentDisplay(running.id)?.text.startsWith('为什么一定要用最小公倍数？（1 人）'), true);

  // 控台隐藏鲁宝宝提问：从大屏、高频与聊天流一并撤下；控台仍保留该条并标记隐藏。
  const hidden = store.setDirector(running.id, { pinned: [], hidden: [botQuestion!.id] });
  assert.deepEqual(hidden.hidden, [botQuestion!.id]);
  const hiddenShown = store.display(running.id);
  assert.deepEqual(hiddenShown.questions.map(item => item.id), [student.id]);
  assert.equal((hiddenShown.streamBotMessages ?? []).some(item => item.id === `post:${botQuestion!.id}`), false);
  // 不上屏只撤下大屏展示；手机高频问题与学生提问一样仍保留该条（学生提问的隐藏也不影响手机排行）。
  assert.equal(store.frequentQuestionsForParticipant(running.id, 'p-one').groups.some(group => group.bot), true);
  assert.equal(store.frequentDisplay(running.id)?.text, '为什么先通分？（1 人）');
  const hiddenFeed = store.feed(running.id);
  assert.deepEqual(hiddenFeed.hidden, [botQuestion!.id]);
  assert.equal(hiddenFeed.questions.some(item => item.bot), true);

  // 观点分享不是提问：不能作为提问置顶；未知 id 仍返回 404。
  assert.throws(() => store.setDirector(running.id, { pinned: [botShare!.id], hidden: [] }), { statusCode: 404 });
  assert.throws(() => store.setDirector(running.id, { pinned: [randomUUID()], hidden: [] }), { statusCode: 404 });
});

test('语音点名回答心得或同组重复提问：回复仍进大屏展示并挂到对应提问卡片，隐藏后同步消失', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  let at = 2_000;
  const store = createInteractionStore(db, () => at);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  // 非问题意图发言只进心得墙；语音点名回答后回复不能因为「不在提问榜」而从大屏消失。
  const reflection = store.submit(running.id, 'p-a', 'm-1', '约分我还是不太明白', undefined, '张三');
  // 同组重复提问：组卡片 id 取最早一条；第二位同学的回复也要挂到组卡片并出现在大屏。
  const first = store.submit(running.id, 'p-b', 'm-2', '为什么分子要同时乘同一个数？', undefined, '李四');
  const duplicate = store.submit(running.id, 'p-c', 'm-3', '  为什么分子要同时乘同一个数？ ', undefined, '王五');
  assert.equal(store.display(running.id).questions.length, 1);
  assert.equal(store.display(running.id).questions[0]?.id, first.id);

  at = 2_100;
  assert.equal(store.saveBotReply({ meetingId: running.id, questionId: reflection.id, questionSequence: reflection.sequence,
    authorName: '鲁宝宝', text: '@张三 约分是把分子分母同除以公因数。', status: 'done' }), true);
  at = 2_200;
  assert.equal(store.saveBotReply({ meetingId: running.id, questionId: duplicate.id, questionSequence: duplicate.sequence,
    authorName: '鲁宝宝', text: '@王五 为了保持分数大小不变。', status: 'done' }), true);

  const shown = store.display(running.id);
  assert.deepEqual(shown.questions[0]?.botReply, { authorName: '鲁宝宝', text: '@王五 为了保持分数大小不变。' },
    '组卡片带出同组任意一条原始提问的已完成回复');
  assert.equal(shown.botMessages.some(message => message.kind === 'reply' && message.questionId === reflection.id), true);
  assert.equal(shown.botMessages.some(message => message.kind === 'reply' && message.questionId === duplicate.id), true);

  // 隐藏心得：对应回复同步隐藏，另一条不受影响。
  store.setDirector(running.id, { pinned: [], hidden: [reflection.id] });
  const hiddenReflection = store.display(running.id);
  assert.equal(hiddenReflection.reflections.some(item => item.id === reflection.id), false);
  assert.equal(hiddenReflection.botMessages.some(message => message.questionId === reflection.id), false);
  assert.equal(hiddenReflection.botMessages.some(message => message.questionId === duplicate.id), true);

  // 隐藏提问分组：组内重复提问的回复一起隐藏。
  store.setDirector(running.id, { pinned: [], hidden: [first.id] });
  const hiddenGroup = store.display(running.id);
  assert.equal(hiddenGroup.questions.length, 0);
  assert.equal(hiddenGroup.botMessages.some(message => message.questionId === duplicate.id), false);
});

test('迁移 039 幂等：老库升级后 interaction_bot_posts 表结构齐全且可重复创建 store', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const columns = (db.prepare('PRAGMA table_info(interaction_bot_posts)').all() as Array<{ name: string }>).map(column => column.name);
  for (const name of ['seq', 'id', 'meeting_id', 'kind', 'author_name', 'text', 'evidence_json',
    'evidence_key', 'covered_from_ms', 'covered_to_ms', 'status', 'created_at']) {
    assert.ok(columns.includes(name), `缺少字段 ${name}`);
  }
  const indexes = db.prepare("PRAGMA index_list('interaction_bot_posts')").all() as Array<{ name: string }>;
  assert.ok(indexes.some(index => index.name === 'idx_bot_posts_meeting'));
  // 二次创建 store：CREATE IF NOT EXISTS 幂等，不丢已有数据。
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  assert.equal(store.saveBotPost({
    meetingId: running.id, kind: 'share', authorName: '鲁宝宝', text: '一开始就存的主动发文。',
    evidence: [{ quote: '一句原文', startMs: 0, endMs: 1_000, segmentIds: ['s1'] }], coveredFromMs: 0, coveredToMs: 1_000,
  }), true);
  const reopened = createInteractionStore(db, () => 2_000);
  assert.equal(reopened.readBotPosts(running.id).length, 1);
});

test('interactionActivity 统计发言、收到的他人点赞（不含自赞）与本场曾举手，并给出现场排序依据', t => {
  const { meetings, questions, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  const askA = questions.submit(running.id, 'alice', 'a-1', '问题一：分数基本性质？');
  questions.submit(running.id, 'alice', 'a-2', '心得：约分要先找公因数。');
  const askB = questions.submit(running.id, 'bob', 'b-1', '问题二：通分怎么做？');
  questions.setVote(running.id, 'bob', askA.id, true);
  questions.setVote(running.id, 'alice', askA.id, true);
  questions.setVote(running.id, 'carol', askB.id, true);
  questions.raiseHand(running.id, 'alice', '爱丽丝');
  questions.raiseHand(running.id, 'bob', '鲍勃');
  questions.lowerHand(running.id, 'bob');

  const activity = questions.interactionActivity(running.id);
  assert.equal(activity.scores.get('alice'), 4, '2 条发言 + 他人 1 赞（自赞不计） + 曾举手 1');
  assert.equal(activity.scores.get('bob'), 3, '1 条发言 + 他人 1 赞 + 曾举手 1（放下不扣分）');
  assert.equal(activity.scores.get('carol'), undefined, '只点赞别人不计入自己的互动分');
  assert.equal(activity.total, 7);
});

test('interactionActivity 没有互动时返回空表，且不同场互不影响', t => {
  const { meetings, questions, apply } = open(t);
  const original = meetings.getCurrent();
  assert.deepEqual(questions.interactionActivity(original.id), { scores: new Map(), total: 0 });
  const running = apply(original, { action: 'start' });
  questions.submit(running.id, 'alice', 'a-1', '本场问题');
  const ended = apply(running, { action: 'end' });
  const next = apply(ended, { action: 'exit' });
  assert.equal(questions.interactionActivity(running.id).total, 1);
  assert.equal(questions.interactionActivity(next.id).total, 0);
});
