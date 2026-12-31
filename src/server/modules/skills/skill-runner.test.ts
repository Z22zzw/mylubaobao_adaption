import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { latestMeetingArchiveSkillId, meetingOverviewSkillId, type MeetingOverview } from '../../../contracts/skills.ts';
import { createChatStore } from '../agent/chat-store.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createSkillRunner } from './skill-runner.ts';

const output: MeetingOverview = { topic: '合成会议', speaker: '演讲人', phase: 'draft', remainingMs: 300_000 };
const request = (conversationId: string) => ({ requestId: randomUUID(), skillId: meetingOverviewSkillId, conversationId, input: {} });

test('only registered skills can execute and a request has one immutable receipt', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meeting = createMeetingStore(db, () => false).getCurrent();
  const chat = createChatStore(db, () => 1);
  const first = chat.ensureConversation(randomUUID());
  const second = chat.ensureConversation(randomUUID());
  let executions = 0;
  const stored = { ...output, privateFixture: '不可公开的字段' };
  const runner = createSkillRunner(db, () => {
    executions += 1;
    return { meetingId: meeting.id, output: stored };
  }, () => null);
  const command = request(first.id);
  assert.deepEqual(runner.skills().map(skill => [skill.id, skill.version]), [
    [meetingOverviewSkillId, '1.0.0'], [latestMeetingArchiveSkillId, '1.0.0'],
  ]);
  assert.throws(() => runner.run({ ...command, skillId: 'shell' }), { statusCode: 404, code: 'SKILL_NOT_FOUND' });
  assert.throws(() => runner.run({ ...command, input: { command: 'date' } }), { statusCode: 400, code: 'INVALID_SKILL_INPUT' });
  assert.throws(() => runner.run({ ...command, conversationId: randomUUID() }), { statusCode: 404, code: 'CONVERSATION_NOT_FOUND' });
  assert.equal(executions, 0);

  const result = runner.run(command);
  assert.equal(result.status, 'completed');
  assert.equal(result.meetingId, meeting.id);
  assert.equal(result.skillVersion, '1.0.0');
  assert.deepEqual(result.output, output);
  assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0);
  assert.equal(chat.detail(first.id).conversation.updatedAt, result.createdAt);
  assert.equal(chat.detail(second.id).conversation.updatedAt, 1);
  assert.deepEqual(runner.run(command), result);
  assert.throws(() => runner.run({ ...command, conversationId: second.id }), { statusCode: 409, code: 'REQUEST_ID_CONFLICT' });
  assert.equal(executions, 1);
  assert.deepEqual(runner.list(first.id), { runs: [result], hasMore: false, page: 1 });
  assert.deepEqual(runner.list(second.id), { runs: [], hasMore: false, page: 1 });
});

test('missing and failed overview reads persist safe failures and create no meeting', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createMeetingStore(db, () => false);
  const conversation = createChatStore(db).ensureConversation(randomUUID());
  let fail = false;
  const runner = createSkillRunner(db, () => {
    if (fail) throw new Error('private path fixture');
    return null;
  }, () => null);
  const first = request(conversation.id);
  const absent = runner.run(first);
  assert.equal(absent.status, 'failed');
  assert.equal(absent.meetingId, null);
  assert.equal(absent.output, null);
  assert.equal(absent.error?.code, 'NO_CURRENT_MEETING');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM meetings').get()?.count, 0);

  fail = true;
  const broken = runner.run(request(conversation.id));
  assert.equal(broken.status, 'failed');
  assert.equal(broken.error?.code, 'SKILL_EXECUTION_FAILED');
  assert.doesNotMatch(JSON.stringify(broken), /private path fixture/);
  assert.deepEqual(runner.run(first), absent);
  assert.deepEqual(runner.list().runs, [broken, absent]);
});

test('history survives reopening, pages newest first, and follows meeting and conversation deletion', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-skill-runner-'));
  const path = join(directory, 'data.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const firstDb = new DatabaseSync(path);
  let conversationId: string;
  let meetingId: string;
  let command: ReturnType<typeof request>;
  let saved: ReturnType<ReturnType<typeof createSkillRunner>['run']>;
  try {
    const meetings = createMeetingStore(firstDb, () => false);
    const chats = createChatStore(firstDb);
    conversationId = chats.ensureConversation(randomUUID()).id;
    meetingId = meetings.getCurrent().id;
    const runner = createSkillRunner(firstDb, () => ({ meetingId, output }), () => null);
    command = request(conversationId);
    saved = runner.run(command);
    const newer = Array.from({ length: 20 }, () => runner.run(request(conversationId)));
    assert.deepEqual(runner.list(conversationId), { runs: [...newer].reverse(), hasMore: true, page: 1 });
    assert.deepEqual(runner.list(conversationId, 2), { runs: [saved], hasMore: false, page: 2 });
  } finally {
    firstDb.close();
  }

  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false);
  const runner = createSkillRunner(db, () => null, () => null);
  assert.deepEqual(runner.run(command), saved);
  let current = meetings.getCurrent();
  for (const action of ['start', 'end', 'exit'] as const) {
    current = meetings.applyCommand(current.id, { action, requestId: randomUUID(), expectedRevision: current.revision });
  }
  const unassociated = runner.run(request(conversationId));
  meetings.deleteArchive(meetingId);
  assert.deepEqual(runner.list().runs, [unassociated]);
  db.prepare('DELETE FROM chat_conversations WHERE id = ?').run(conversationId);
  assert.deepEqual(runner.list().runs, []);
  assert.throws(() => runner.list(conversationId), { statusCode: 404, code: 'CONVERSATION_NOT_FOUND' });
});
