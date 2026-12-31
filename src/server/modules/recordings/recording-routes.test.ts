import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import type { RecordingStatus } from '../../../contracts/recording.ts';
import { createApp } from '../../app.ts';

test('audio routes enforce one owner, persist idempotent PCM, and export a playable WAV for the same meeting', async (t) => {
  const app = createApp({ databasePath: ':memory:' });
  t.after(() => app.close());
  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const path = '/api/meetings/' + meeting.id;
  const ownerId = randomUUID();
  const other = randomUUID();

  async function command(action: 'start' | 'pause' | 'resume' | 'end' | 'exit') {
    const response = await app.inject({
      method: 'POST', url: path + '/commands', payload: { action, requestId: randomUUID(), expectedRevision: meeting.revision },
    });
    assert.equal(response.statusCode, 200, response.body);
    meeting = response.json<MeetingSnapshot>();
  }
  const start = (owner: string) => app.inject({
    method: 'POST', url: path + '/recording/start', payload: { ownerId: owner },
  });
  const stop = (status: RecordingStatus) => app.inject({
    method: 'POST', url: path + '/recording/stop', payload: { ownerId, generation: status.generation, reason: 'transition' },
  });
  const append = (status: RecordingStatus, pcm: Buffer) => app.inject({
    method: 'PUT', url: path + '/recording/chunks/' + status.nextSequence, payload: pcm,
    headers: {
      'content-type': 'application/octet-stream',
      'x-recording-owner': ownerId, 'x-recording-generation': String(status.generation),
      'x-recording-started-at': String(status.serverTime),
    },
  });

  assert.equal((await start(ownerId)).statusCode, 409);
  await command('start');
  const firstStart = await start(ownerId);
  assert.equal(firstStart.statusCode, 200, firstStart.body);
  const first = firstStart.json<RecordingStatus>();
  assert.equal(first.owned, true);
  assert.equal((await start(other)).statusCode, 409);
  const voiceStart = await app.inject({
    method: 'POST', url: '/api/agent/voice/sessions', payload: { id: randomUUID() },
  });
  assert.equal(voiceStart.statusCode, 409);
  assert.equal(voiceStart.json().code, 'MEETING_AUDIO_IN_USE');
  assert.equal((await app.inject(path + '/recording/audio')).statusCode, 409);
  const pcm = Buffer.alloc(320, 0x11);
  const firstAppend = await append(first, pcm);
  assert.equal(firstAppend.statusCode, 200, firstAppend.body);
  assert.equal((await append(first, pcm)).json().nextSequence, first.nextSequence + 1);
  assert.equal((await append(first, Buffer.alloc(320, 0x22))).statusCode, 409);
  await setTimeout(15);
  assert.equal((await stop(first)).statusCode, 200);
  await command('pause');
  assert.equal((await append({ ...first, nextSequence: first.nextSequence + 1 }, pcm)).statusCode, 409);
  await setTimeout(15);
  await command('resume');
  const secondStart = await start(ownerId);
  assert.equal(secondStart.statusCode, 200, secondStart.body);
  const second = secondStart.json<RecordingStatus>();
  assert.ok(second.generation !== null && first.generation !== null && second.generation > first.generation);
  assert.equal(second.nextSequence, 0);
  const tail = Buffer.alloc(160, 0x33);
  assert.equal((await append(second, tail)).statusCode, 200);
  await setTimeout(10);
  assert.equal((await stop(second)).statusCode, 200);
  await command('end');

  const audio = path + '/recording/audio';
  const head = await app.inject({ method: 'HEAD', url: audio });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-type'], 'audio/wav');
  assert.equal(head.headers['content-length'], String(44 + pcm.length + tail.length));
  assert.equal(head.rawPayload.length, 0);
  const wav = await app.inject(audio);
  assert.equal(wav.statusCode, 200, wav.body);
  assert.equal(wav.rawPayload.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.rawPayload.readUInt16LE(22), 1);
  assert.equal(wav.rawPayload.readUInt32LE(24), 16_000);
  assert.equal(wav.rawPayload.readUInt16LE(34), 16);
  assert.deepEqual(wav.rawPayload.subarray(44), Buffer.concat([pcm, tail]));
  const range = await app.inject({ url: audio, headers: { range: 'bytes=44-59' } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.headers['content-range'], `bytes 44-59/${wav.rawPayload.length}`);
  assert.deepEqual(range.rawPayload, pcm.subarray(0, 16));
  const detail = await app.inject(path + '/materials');
  assert.equal(detail.json().recording.byteLength, wav.rawPayload.length);
  assert.ok(detail.json().recording.gaps.some((gap: { reason: string }) => gap.reason === 'paused'));
  const zip = await app.inject(path + '/export');
  assert.equal(zip.statusCode, 200);
  assert.ok(zip.rawPayload.includes(Buffer.from('recording.wav')));

  await command('exit');
  assert.equal((await app.inject({ method: 'DELETE', url: path })).statusCode, 204);
  assert.equal((await app.inject(audio)).statusCode, 404);
});
