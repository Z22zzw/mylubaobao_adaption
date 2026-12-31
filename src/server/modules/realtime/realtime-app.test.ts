import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createApp } from '../../app.ts';

test('会议实时长轮询：握手即返回，快照变化后挂起的请求立即拿到最新数据', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-realtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = createApp({ databasePath: join(directory, 'app.sqlite') });
  try {
    const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
    const base = `/api/meetings/${meeting.id}/realtime`;
    const handshake = await app.inject(base + '?since=-1&topics=session,interaction');
    assert.equal(handshake.statusCode, 200);
    const start = handshake.json<{ seq: number; changed: string[] }>();
    assert.deepEqual(start.changed, []);

    const pending = app.inject(`${base}?since=${start.seq}&topics=session`);
    const command = await app.inject({
      method: 'POST', url: `/api/meetings/${meeting.id}/commands`,
      payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start' },
    });
    assert.equal(command.statusCode, 200);
    const response = await pending;
    assert.equal(response.statusCode, 200);
    const body = response.json<{ seq: number; changed: string[]; snapshot?: MeetingSnapshot }>();
    assert.ok(body.changed.includes('session'));
    assert.equal(body.snapshot?.phase, 'running');
    assert.ok(body.seq > start.seq);
  } finally {
    await app.close();
  }
});

test('会议实时长轮询：讲台翻页命令落库即唤醒，不等任何采样周期', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-realtime-page-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = createApp({ databasePath: join(directory, 'app.sqlite') });
  try {
    const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
    const base = `/api/meetings/${meeting.id}/realtime`;
    const handshake = await app.inject(base + '?since=-1&topics=session');
    const start = handshake.json<{ seq: number }>();
    const pending = app.inject(`${base}?since=${start.seq}&topics=session`);
    const command = await app.inject({
      method: 'POST', url: `/api/meetings/${meeting.id}/commands`,
      payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'course-page', page: 3 },
    });
    assert.equal(command.statusCode, 200);
    const response = await pending;
    assert.equal(response.json<{ snapshot?: MeetingSnapshot }>().snapshot?.coursePage.page, 3);
  } finally {
    await app.close();
  }
});
