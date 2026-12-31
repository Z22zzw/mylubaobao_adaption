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
  let now = 2_000;
  const store = createInteractionStore(db, () => now);
  const apply = (meeting: MeetingSnapshot, action: Action) => meetings.applyCommand(meeting.id, {
    ...action, expectedRevision: meeting.revision, requestId: randomUUID(),
  });
  return { db, meetings, store, apply, setNow: (value: number) => { now = value; } };
}

test('举手默认开启（内化能力），兼容旧开关写入并持久化，结束后只读', t => {
  const { db, meetings, store, apply } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  assert.equal(store.raiseEnabled(running.id), true, '默认开启，无需控台开关');
  assert.equal(store.display(running.id).raiseEnabled, true);
  assert.deepEqual(store.display(running.id).raises, []);
  assert.ok(store.raiseHand(running.id, 'p-one', '张三', 'student-1'), '默认即可举手');

  // 兼容旧接口：显式关闭后持久化生效（新 UI 不再暴露该开关）。
  assert.equal(store.setRaiseEnabled(running.id, false), false);
  assert.equal(store.raiseEnabled(running.id), false);
  assert.throws(() => store.raiseHand(running.id, 'p-two', '李四'),
    { statusCode: 403, code: 'INTERACTION_RAISE_DISABLED' });
  const reopened = createInteractionStore(db, () => 3_000);
  assert.equal(reopened.raiseEnabled(running.id), false, '旧设置重启后仍读回');
  assert.equal(store.setRaiseEnabled(running.id, true), true);
  assert.equal(reopened.raiseEnabled(running.id), true);

  const paused = apply(running, { action: 'pause' });
  const ended = apply(paused, { action: 'end' });
  assert.throws(() => store.setRaiseEnabled(ended.id, false),
    { statusCode: 410, code: 'INTERACTION_ENDED' });
  assert.equal(store.raiseEnabled(ended.id), true, '结束后仅拒绝修改，不丢已保存的设置');
});

test('举手队列幂等、按先后排队，支持放下、清空、回答标记，并进入展示/实时流/控台', t => {
  const { db, meetings, store, apply, setNow } = open(t);
  const running = apply(meetings.getCurrent(), { action: 'start' });
  store.setRaiseEnabled(running.id, true);

  const base = store.display(running.id).revision;
  setNow(2_000);
  const first = store.raiseHand(running.id, 'p-one', ' 张三 ', 'student-2');
  assert.deepEqual(first, { participantId: 'p-one', authorName: '张三', authorAvatar: 'student-2', raisedAt: 2_000 });
  assert.equal(store.display(running.id).revision, base + 1, '举手计入展示 revision');
  setNow(2_500);
  store.raiseHand(running.id, 'p-two', '李四');
  assert.equal(store.display(running.id).revision, base + 2);

  // 重复举手幂等：保留原排队时间，不改变队列顺序。
  setNow(2_700);
  const repeated = store.raiseHand(running.id, 'p-one', '张三', 'student-2');
  assert.equal(repeated.raisedAt, 2_000);
  assert.equal(store.display(running.id).revision, base + 2, '重复举手不重复计数');
  assert.deepEqual(store.listRaises(running.id).map(item => [item.participantId, item.authorName, item.raisedAt]), [
    ['p-one', '张三', 2_000],
    ['p-two', '李四', 2_500],
  ]);

  const display = store.display(running.id);
  assert.equal(display.raiseEnabled, true);
  assert.deepEqual(display.raises.map(item => [item.participantId, item.authorName, item.authorAvatar]), [
    ['p-one', '张三', 'student-2'], ['p-two', '李四', undefined],
  ]);
  const live = store.liveFeed(running.id, 'p-one');
  assert.equal(live.raiseEnabled, true);
  assert.deepEqual(live.raises.map(item => [item.participantId, item.mine]), [['p-one', true], ['p-two', false]]);
  const feed = store.feed(running.id);
  assert.equal(feed.raiseEnabled, true);
  assert.deepEqual(feed.raises.map(item => item.participantId), ['p-one', 'p-two']);
  // 举手不写入提问/心得：互动内容仍为空。
  assert.deepEqual(feed.questions, []);
  assert.deepEqual(feed.reflections, []);
  assert.deepEqual(store.list(running.id).questions, []);

  // 放下举手：只处理仍在队列中的记录。
  assert.equal(store.lowerHand(running.id, 'p-one'), true);
  assert.equal(store.lowerHand(running.id, 'p-one'), false);
  assert.deepEqual(store.listRaises(running.id).map(item => item.participantId), ['p-two']);
  assert.equal(store.display(running.id).revision, base + 1, '放下后计数回落');

  // 再次举手重新排到队尾。
  setNow(3_000);
  store.raiseHand(running.id, 'p-one', '张三', 'student-2');
  assert.deepEqual(store.listRaises(running.id).map(item => [item.participantId, item.raisedAt]), [['p-two', 2_500], ['p-one', 3_000]]);

  // 鲁宝宝回答后标记已回应：从队列移除，再次举手重新计时。
  assert.equal(store.answeredRaise(running.id, 'p-two'), true);
  assert.equal(store.answeredRaise(running.id, 'p-two'), false);
  assert.deepEqual(store.listRaises(running.id).map(item => item.participantId), ['p-one']);
  setNow(3_500);
  store.raiseHand(running.id, 'p-two', '李四');
  assert.equal(store.listRaises(running.id)[1]?.raisedAt, 3_500);

  // 清空举手：队列清空但记录保留（标记 cleared）。
  assert.equal(store.clearRaises(running.id), 2);
  assert.equal(store.clearRaises(running.id), 0);
  assert.deepEqual(store.listRaises(running.id), []);
  const states = (db.prepare('SELECT state FROM interaction_raises WHERE meeting_id = ?').all(running.id) as Array<{ state: string }>)
    .map(row => row.state);
  assert.deepEqual(states.sort(), ['cleared', 'cleared']);

  // 匿名/未确认身份不能举手（由 participant-core 与 store 共同把守）。
  assert.throws(() => store.raiseHand(running.id, 'p-one', '   '), { statusCode: 403, code: 'INTERACTION_RAISE_IDENTITY' });

  // 课间休息：新的举手与放下都返回 409；清空允许（控台整理队列）。
  store.raiseHand(running.id, 'p-one', '张三');
  const paused = apply(running, { action: 'pause' });
  assert.throws(() => store.raiseHand(paused.id, 'p-two', '李四'), { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.throws(() => store.lowerHand(paused.id, 'p-one'), { statusCode: 409, code: 'INTERACTION_PAUSED' });
  assert.equal(store.clearRaises(paused.id), 1);

  // 结束后：展示不再出现举手区，写入全部拒绝。
  const resumed = apply(paused, { action: 'resume' });
  store.raiseHand(resumed.id, 'p-one', '张三');
  const ended = apply(resumed, { action: 'end' });
  assert.deepEqual(store.display(ended.id).raises, [], '结束后的画布不展示举手');
  assert.throws(() => store.raiseHand(ended.id, 'p-one', '张三'), { statusCode: 410 });
  assert.throws(() => store.clearRaises(ended.id), { statusCode: 410, code: 'INTERACTION_ENDED' });
  assert.deepEqual(store.liveFeed(ended.id, 'p-one').raises, []);
});

test('迁移 040 幂等：举手与入口设置表结构齐全，重复创建 store 保留开关与队列', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_100);
  const columns = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
  for (const name of ['meeting_id', 'participant_id', 'author_name', 'author_avatar', 'raised_at', 'state', 'updated_at']) {
    assert.ok(columns('interaction_raises').includes(name), `interaction_raises 缺少字段 ${name}`);
  }
  for (const name of ['meeting_id', 'raise_enabled', 'updated_at']) {
    assert.ok(columns('interaction_entry_settings').includes(name), `interaction_entry_settings 缺少字段 ${name}`);
  }
  const indexes = db.prepare("PRAGMA index_list('interaction_raises')").all() as Array<{ name: string }>;
  assert.ok(indexes.some(index => index.name === 'interaction_raises_queue'));

  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  store.setRaiseEnabled(running.id, true);
  store.raiseHand(running.id, 'p-one', '张三', 'student-1');
  // 二次创建 store：CREATE IF NOT EXISTS 幂等，开关与队列都保留。
  const reopened = createInteractionStore(db, () => 2_100);
  assert.equal(reopened.raiseEnabled(running.id), true);
  assert.deepEqual(reopened.listRaises(running.id).map(item => item.participantId), ['p-one']);
});
