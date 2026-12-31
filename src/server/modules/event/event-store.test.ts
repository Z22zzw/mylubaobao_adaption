import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { EventReflectionContent } from '../../../contracts/event.ts';
import { createEventStore, EventError } from './event-store.ts';

function fixture() {
  const db = new DatabaseSync(':memory:');
  const meetingId = randomUUID();
  let time = 1_000;
  const store = createEventStore(db, () => time);
  return { db, meetingId, store, advance: (ms: number) => { time += ms; } };
}

const content: EventReflectionContent = {
  insight: '我意识到增长不是流量问题，而是复购结构问题。',
  mindset: '过去把客户分层当作销售技巧，现在看作组织资源配置。',
  practice: '我们是否把最优质的交付能力放在了高复购客户身上？',
  nextSteps: '下周重新梳理前 20 位客户的交付投入与利润贡献。',
  facts: ['复购率比新客转化率更能预测长期利润'],
};

test('大屏默认隐藏字幕且只有一个 revision，所有写入都推进 revision', () => {
  const { meetingId, store } = fixture();
  const initial = store.state(meetingId);
  assert.equal(initial.screen.showCaptions, false);
  assert.equal(initial.screen.area, 'both');
  assert.equal(initial.revision, 1);
  const next = store.setScreen(meetingId, { showCaptions: true, area: 'summary' });
  assert.equal(next.showCaptions, true);
  assert.equal(next.area, 'summary');
  assert.equal(next.revision, 2);
  assert.equal(store.state(meetingId).revision, 2);
});

test('字幕开关只影响展示状态，不触碰逐字稿数据', () => {
  const { meetingId, store, db } = fixture();
  // 建一张真实结构的字幕表，确认 store 从不写入或删除它。
  db.exec('CREATE TABLE meeting_caption_segments (id TEXT, meeting_id TEXT, text TEXT, corrected_text TEXT)');
  db.prepare('INSERT INTO meeting_caption_segments VALUES (?, ?, ?, NULL)').run('s1', meetingId, '嘉宾原话');
  store.setScreen(meetingId, { showCaptions: false });
  const rows = db.prepare('SELECT * FROM meeting_caption_segments').all() as Array<{ text: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.text, '嘉宾原话');
});

test('环节切换保证同一时刻只有一个 active，按排序自动结转 done / upcoming', () => {
  const { meetingId, store, advance } = fixture();
  const first = store.addSegment(meetingId, { title: '开场', speaker: '主持人' });
  const second = store.addSegment(meetingId, { title: '主题分享', speaker: '张伟' });
  const third = store.addSegment(meetingId, { title: '圆桌', speaker: '李娜' });
  store.activateSegment(meetingId, second.id);
  advance(10);
  store.activateSegment(meetingId, third.id);
  const segments = store.segments(meetingId);
  assert.deepEqual(segments.map(s => s.status), ['done', 'done', 'active']);
  // first 在切到 second 时就结束，后续切换不得改写既有的结束时间。
  assert.equal(segments[0]?.endedAt, 1_000);
  assert.equal(store.screen(meetingId).activeSegmentId, third.id);
  assert.equal(segments[1]?.startedAt, 1_000);
  assert.equal(first.status, 'upcoming');
});

test('结束当前环节后大屏不再指向任何 active 环节', () => {
  const { meetingId, store } = fixture();
  const segment = store.addSegment(meetingId, { title: '分享一' });
  store.activateSegment(meetingId, segment.id);
  const state = store.finishActiveSegment(meetingId);
  assert.equal(state.screen.activeSegmentId, null);
  assert.equal(state.segments[0]?.status, 'done');
});

test('共学感悟以草稿创建，确认后才上屏，且发布自动设为精选', () => {
  const { meetingId, store } = fixture();
  const draft = store.createReflection(meetingId, {
    content, source: { fromMs: 0, toMs: 12_000, segments: 3 },
  });
  assert.equal(draft.status, 'draft');
  assert.equal(store.state(meetingId).screen.featuredReflectionId, null);
  const confirmed = store.confirmReflection(meetingId, draft.id, false);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(store.state(meetingId).screen.featuredReflectionId, null);
  const published = store.confirmReflection(meetingId, draft.id, true);
  assert.equal(published.status, 'published');
  assert.equal(store.state(meetingId).screen.featuredReflectionId, draft.id);
  assert.deepEqual(published.content.facts, content.facts);
});

test('大屏控制只接受枚举与合法 UUID，错误输入抛 400', () => {
  const { meetingId, store } = fixture();
  assert.throws(() => store.setScreen(meetingId, { area: 'invalid' }), (error: unknown) =>
    error instanceof EventError && error.statusCode === 400);
  assert.throws(() => store.setScreen(meetingId, { featuredQuestionId: 'not-a-uuid' }), (error: unknown) =>
    error instanceof EventError && error.statusCode === 400);
  assert.throws(() => store.setScreen(meetingId, { showCaptions: 'yes' }), (error: unknown) =>
    error instanceof EventError && error.statusCode === 400);
});

test('评论隐藏后不出现在大屏状态，但可通过接口恢复', () => {
  const { meetingId, store } = fixture();
  const target = randomUUID();
  const comment = store.addComment(meetingId, { targetId: target, text: '这个视角很有启发', authorName: '王总' });
  assert.equal(store.comments(meetingId).length, 1);
  store.setCommentHidden(meetingId, comment.id, true);
  assert.equal(store.comments(meetingId).length, 0);
  store.setCommentHidden(meetingId, comment.id, false);
  assert.equal(store.comments(meetingId)[0]?.text, '这个视角很有启发');
});

test('语义聚类按环节替换，保留支持人数并推进大屏 revision', () => {
  const { meetingId, store } = fixture();
  const q1 = randomUUID();
  const q2 = randomUUID();
  const segment = store.addSegment(meetingId, { title: '分享一' });
  const before = store.screen(meetingId).revision;
  store.saveClusters(meetingId, [{ title: '现金流管理', summary: '多位企业家关注回款周期', questionIds: [q1, q2], participantCount: 9 }], segment.id);
  const clusters = store.clusters(meetingId);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]?.participantCount, 9);
  assert.equal(store.screen(meetingId).revision, before + 1);
  store.saveClusters(meetingId, [{ title: '组织协同', summary: '', questionIds: [q1], participantCount: 3 }], segment.id);
  assert.deepEqual(store.clusters(meetingId).map(c => c.title), ['组织协同']);
});

test('手机评论按 clientMessageId 幂等，重复提交不产生第二条', () => {
  const { meetingId, store } = fixture();
  const clientMessageId = randomUUID();
  const first = store.addComment(meetingId, { targetId: meetingId, text: '很受启发', authorName: '陈总', clientMessageId });
  const again = store.addComment(meetingId, { targetId: meetingId, text: '很受启发', authorName: '陈总', clientMessageId });
  assert.equal(again.id, first.id);
  assert.equal(store.comments(meetingId).length, 1);
  assert.equal(store.state(meetingId).revision, 1);
  assert.throws(() => store.addComment(meetingId, { targetId: meetingId, text: '无效凭据', clientMessageId: 'bad' }),
    (error: unknown) => error instanceof EventError && error.statusCode === 400);
});

test('自动生成开关可读写，且能按环节判断草稿是否已存在', () => {
  const { meetingId, store } = fixture();
  assert.equal(store.screen(meetingId).autoReflection, true);
  const segment = store.addSegment(meetingId, { title: '主题分享' });
  assert.equal(store.hasReflectionForSegment(meetingId, segment.id), false);
  store.createReflection(meetingId, { segmentId: segment.id, content, source: { fromMs: 0, toMs: 1_000, segments: 1 } });
  assert.equal(store.hasReflectionForSegment(meetingId, segment.id), true);
  const screen = store.setScreen(meetingId, { autoReflection: false });
  assert.equal(screen.autoReflection, false);
  assert.equal(store.state(meetingId).screen.autoReflection, false);
});
