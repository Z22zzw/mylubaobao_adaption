import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';
import { mergeWaves, splitSpeech } from './minutes-speech.ts';

function wave(dataBytes: number): Buffer {
  const data = Buffer.alloc(dataBytes, 1);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(16_000, 4);
  fmt.writeUInt32LE(32_000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + 8 + fmt.length + 8 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  const fmtChunk = Buffer.alloc(8);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(fmt.length, 4);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, fmtChunk, fmt, dataHeader, data]);
}

test('splitSpeech breaks long text into synthesis-sized clauses', () => {
  const limit = agentVoiceLimits.maxSpeechLength;
  const text = Array.from({ length: 40 }, (_, index) => `这是第${index + 1}条需要朗读的会议要点。`).join('');
  const parts = splitSpeech(text);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Array.from(part).length <= limit);
  assert.equal(parts.join(''), text.replace(/\s+/gu, ' '));
});

test('mergeWaves concatenates PCM data into one valid WAV', () => {
  const merged = mergeWaves([wave(10), wave(20), wave(30)]);
  assert.equal(merged.toString('ascii', 0, 4), 'RIFF');
  assert.equal(merged.toString('ascii', 8, 12), 'WAVE');
  let offset = 12;
  let totalData = 0;
  while (offset + 8 <= merged.length) {
    const id = merged.toString('ascii', offset, offset + 4);
    const size = merged.readUInt32LE(offset + 4);
    if (id === 'data') totalData = size;
    offset += 8 + size + (size % 2);
  }
  assert.equal(totalData, 60);
  assert.equal(merged.readUInt32LE(4), merged.length - 8);
});

import Fastify from 'fastify';
import { registerMinutesSpeechRoutes } from './minutes-speech-routes.ts';

const sampleWav = wave(4);

test('minutes speech route synthesizes long text in parts and returns one WAV', async t => {
  const app = Fastify();
  t.after(() => app.close());
  const calls: string[] = [];
  registerMinutesSpeechRoutes(app, async (text, signal) => {
    assert.equal(signal.aborted, false);
    calls.push(text);
    return sampleWav;
  });
  for (const payload of [{ text: '  ' }, { text: 'x'.repeat(20_001) }, { text: 'a', extra: 1 }, []]) {
    const response = await app.inject({ method: 'POST', url: '/api/minutes/speech', payload });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'MINUTES_SPEECH_INPUT');
  }
  assert.deepEqual(calls, []);
  const text = Array.from({ length: 40 }, (_, index) => `第${index + 1}条会议要点。`).join('');
  const response = await app.inject({ method: 'POST', url: '/api/minutes/speech', payload: { text } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'audio/wav');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(calls.length > 1);
  assert.equal(response.rawPayload.toString('ascii', 0, 4), 'RIFF');
});
