import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { chatLimits } from '../../../contracts/chat.ts';
import type { WorkshopActivity } from '../../../contracts/installed-skills.ts';
import { createChatStore, type ChatTurnInput, type StoredChatAttachment } from './chat-store.ts';

const attachment: StoredChatAttachment = {
  name: '合成样例.txt', mime: 'text/plain', size: 3, bytes: Buffer.from('TXT'),
};

function turn(conversationId: string, requestId: string): ChatTurnInput {
  return {
    conversationId, requestId, providerId: 'provider-a', providerRevision: 2,
    modelId: 'model-a', prompt: '合成问题', attachments: [], fingerprint: 'a'.repeat(64),
  };
}

function openStore(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return createChatStore(db);
}

test('request replay is scoped to the original conversation and only one request can run there', t => {
  const store = openStore(t);
  const conversation = store.ensureConversation('a');
  assert.deepEqual(store.ensureConversation('a'), conversation);
  store.ensureConversation('b');

  const input = turn('a', 'request-a');
  const started = store.startTurn(input);
  assert.equal(started.status, 'running');
  assert.deepEqual(store.replayTurn('a', 'request-a', input.fingerprint), started);
  assert.throws(() => store.replayTurn('b', 'request-a', input.fingerprint), { code: 'REQUEST_ID_CONFLICT' });
  assert.throws(() => store.replayTurn('a', 'request-a', 'b'.repeat(64)), { code: 'REQUEST_ID_CONFLICT' });
  assert.throws(() => store.startTurn(input), { code: 'CHAT_TURN_EXISTS' });
  assert.throws(() => store.startTurn(turn('a', 'request-c')), { code: 'CHAT_ALREADY_RUNNING' });
  assert.equal(store.startTurn(turn('b', 'request-b')).conversationId, 'b');

  assert.equal(store.appendOutput('request-a', 'partial'), true);
  const cancelled = store.finishTurn('request-a', 'cancelled', 'partial', null);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(store.appendOutput('request-a', 'late chunk'), false);
  assert.deepEqual(store.finishTurn('request-a', 'completed', 'late completion', null), cancelled);
  assert.deepEqual(store.replayTurn('a', 'request-a', input.fingerprint), cancelled);
  assert.equal(store.startTurn(turn('a', 'request-c')).status, 'running');
  assert.equal(store.detail('a').conversation.title, input.prompt);
});

test('attachment bytes commit atomically, remain scoped and survive a database reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-chat-store-'));
  const path = join(directory, 'chat.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(path);
  try {
    const store = createChatStore(db);
    store.ensureConversation('a');
    const input = { ...turn('a', 'request-a'), attachments: [attachment] };
    assert.throws(() => store.startTurn({ ...input, attachments: [attachment, { ...attachment, size: 5 }] }));
    assert.equal(store.findTurn(input.requestId), undefined);
    assert.deepEqual(store.detail('a').turns, []);
    store.startTurn(input);
    store.finishTurn(input.requestId, 'completed', '完成', null);
    store.startTurn(turn('a', 'request-b'));
    store.appendOutput('request-b', '崩溃前的部分回答');
  } finally {
    db.close();
  }
  const reopened = new DatabaseSync(path);
  try {
    const store = createChatStore(reopened);
    store.recoverInterrupted();
    const { turns } = store.detail('a');
    assert.deepEqual(turns.map(({ status, output }) => ({ status, output })), [
      { status: 'completed', output: '完成' },
      { status: 'failed', output: '崩溃前的部分回答' },
    ]);
    assert.match(turns[1].error ?? '', /中断/);
    assert.equal(turns[0].attachments.length, 1);
    const { id, ...metadata } = turns[0].attachments[0];
    assert.ok(id);
    const { bytes, ...expectedMetadata } = attachment;
    assert.deepEqual(metadata, expectedMetadata);
    const [context] = [...store.contextTurns('a')];
    assert.deepEqual(context.turn, turns[0]);
    assert.deepEqual(context.attachments[0], { ...expectedMetadata, bytes });
    store.ensureConversation('b');
    assert.deepEqual([...store.contextTurns('b')], []);
    assert.throws(() => store.detail('b', 'request-a'), { code: 'INVALID_CURSOR' });
  } finally {
    reopened.close();
  }
});

test('history and turns are paginated without silently truncating model context', t => {
  const store = openStore(t);
  for (let index = 0; index <= chatLimits.historyPage; index++) store.ensureConversation('history-' + index);
  const first = store.list(1);
  const second = store.list(2);
  assert.equal(first.hasMore, true);
  assert.equal(first.conversations.length, chatLimits.historyPage);
  assert.equal(second.hasMore, false);
  assert.deepEqual(second.conversations.map(item => item.id), ['history-0']);

  for (let index = 0; index <= chatLimits.turnPage; index++) {
    const id = 'request-' + index;
    store.startTurn(turn('history-0', id));
    store.finishTurn(id, 'completed', 'answer ' + index, null);
  }
  const latest = store.detail('history-0');
  assert.equal(latest.hasOlder, true);
  assert.equal(latest.turns.length, chatLimits.turnPage);
  assert.equal(latest.turns[0].id, 'request-1');
  const older = store.detail('history-0', latest.turns[0].id);
  assert.equal(older.hasOlder, false);
  assert.deepEqual(older.turns.map(item => item.id), ['request-0']);
  assert.throws(() => [...store.contextTurns('history-0')], { code: 'CHAT_CONTEXT_LIMIT' });
});

test('skill activity belongs to its running turn and evidence follows archive deletion', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE meetings (id TEXT PRIMARY KEY); INSERT INTO meetings (id) VALUES ('archive');");
  const store = createChatStore(db, Date.now, true);
  store.ensureConversation('a');
  store.startTurn(turn('a', 'request-a'));

  const loaded: WorkshopActivity = {
    type: 'skill-loaded', skill: { id: 'follow-up', description: '提取会后待办' },
  };
  const read: WorkshopActivity = {
    type: 'archive-evidence', evidence: {
      meetingId: 'archive', topic: '测试会议', endedAt: 100, minutes: null,
      transcript: { sections: [], incomplete: false, hasMore: false },
    },
  };
  assert.equal(store.recordWorkshopActivity('request-a', loaded), true);
  assert.equal(store.recordWorkshopActivity('request-a', read), true);
  assert.deepEqual(store.finishTurn('request-a', 'completed', '完成', null).workshop, [loaded, read]);
  assert.equal(store.recordWorkshopActivity('request-a', read), false);

  const fresh = createChatStore(db, Date.now, true);
  assert.deepEqual(fresh.detail('a').turns[0].workshop, [loaded, read]);
  db.exec("DELETE FROM meetings WHERE id = 'archive'");
  assert.deepEqual(fresh.detail('a').turns[0].workshop, [loaded]);
});
