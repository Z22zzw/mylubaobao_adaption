import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';
import { createCloudPublicInteraction, type CloudShareView } from './cloud-public-interaction.ts';

test('cloud classwork follows the public entry: open, versioned and closed', async t => {
  const app = Fastify();
  const db = new DatabaseSync(':memory:');
  t.after(async () => { await app.close(); db.close(); });
  const meetings = createMeetingStore(db, () => false);
  const meeting = meetings.getCurrent();
  const store = createInteractionStore(db);
  const session = { enabled: () => true, publications: () => [], publish() {}, withdraw() {}, setEnabled() {} };
  const view = { classwork: () => session } as unknown as CloudShareView;
  const cloud = createCloudPublicInteraction(store, app, 'https://qa.example.test', undefined, () => 'code123', view);
  const entry = await cloud.start(meeting.id, 'code123');
  assert.equal(cloud.classwork(meeting.id, entry.qrVersion), session);
  assert.throws(() => cloud.classwork(meeting.id, 'stale-version'), (error: { statusCode?: number; code?: string }) =>
    error.statusCode === 409 && error.code === 'INTERACTION_ENTRY_CHANGED');
  await cloud.stop(meeting.id);
  assert.throws(() => cloud.classwork(meeting.id), (error: { statusCode?: number; code?: string }) =>
    error.statusCode === 410 && error.code === 'INTERACTION_CLOSED');
});
